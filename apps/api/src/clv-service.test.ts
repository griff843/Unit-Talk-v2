import './pick-line-updates-cases.js';
import './market-steam-cases.js';
import './pick-availability-updates-cases.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chooseTrustedClose,
  InMemoryEventRepository,
  isTrustedCloseTime,
  type PickRecord,
} from '@unit-talk/db';
import { cappedEventLinks } from './fixture-capped-links.js';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { processSubmission } from './submission-service.js';
import {
  computeAndAttachCLV,
  computeCLVOutcome,
  isCLVFallbackSource,
  CLOSING_SOURCE_HIERARCHY_VERSION,
  isManualPlayerUnverifiedIdentityPick,
  resolveParticipantId,
  compareLines,
  CLV_CALCULATION_VERSION,
  resolvePickTeamSide,
} from './clv-service.js';

function makeGameTotalPick(overrides: Partial<PickRecord> = {}): PickRecord {
  return {
    id: 'pick-game-total',
    submission_id: 'submission-game-total',
    participant_id: null,
    player_id: null,
    capper_id: null,
    market_type_id: 'game_total_ou',
    sport_id: 'NBA',
    market: 'game_total_ou',
    selection: 'Over 220.5',
    line: 220.5,
    odds: -110,
    stake_units: 1,
    confidence: 0.7,
    source: 'api',
    approval_status: 'approved',
    promotion_status: 'qualified',
    promotion_target: 'best-bets',
    promotion_score: 91,
    promotion_reason: 'test',
    promotion_version: 'v1',
    promotion_decided_at: '2026-06-20T20:00:00.000Z',
    promotion_decided_by: 'api',
    status: 'posted',
    posted_at: '2026-06-20T20:05:00.000Z',
    settled_at: null,
    idempotency_key: null,
    metadata: {},
    created_at: '2026-06-20T20:00:00.000Z',
    updated_at: '2026-06-20T20:05:00.000Z',
    ...overrides,
  };
}

test('ProviderOfferRepository.findClosingLine returns latest offer before cutoff for player props', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_1',
      sportKey: 'NBA',
      line: 24.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-26T20:00:00.000Z',
      idempotencyKey: 'offer-1',
      bookmakerKey: null,
    },
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_1',
      sportKey: 'NBA',
      line: 24.5,
      overOdds: -105,
      underOdds: -115,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-26T21:00:00.000Z',
      idempotencyKey: 'offer-2',
      bookmakerKey: null,
    },
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_1',
      sportKey: 'NBA',
      line: 24.5,
      overOdds: -120,
      underOdds: 100,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-26T22:30:00.000Z',
      idempotencyKey: 'offer-3',
      bookmakerKey: null,
    },
  ]);

  const result = await repositories.providerOffers.findClosingLine({
    providerEventId: 'evt-1',
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: 'PLAYER_1',
    before: '2026-03-26T22:00:00.000Z',
  });

  assert.equal(result?.idempotency_key, 'offer-2');
});

test('ProviderOfferRepository.findClosingLine returns null when no match exists', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const result = await repositories.providerOffers.findClosingLine({
    providerEventId: 'missing-event',
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: 'PLAYER_1',
    before: '2026-03-26T22:00:00.000Z',
  });

  assert.equal(result, null);
});

test('ProviderOfferRepository.findClosingLine handles participant-less markets', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-total',
      providerMarketKey: 'total-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 222.5,
      overOdds: -112,
      underOdds: -108,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-26T22:00:00.000Z',
      idempotencyKey: 'total-1',
      bookmakerKey: null,
    },
  ]);

  const result = await repositories.providerOffers.findClosingLine({
    providerEventId: 'evt-total',
    providerMarketKey: 'total-all-game-ou',
    providerParticipantId: null,
    before: '2026-03-26T23:00:00.000Z',
  });

  assert.equal(result?.idempotency_key, 'total-1');
});

test('computeCLVOutcome uses marketUniverseId provenance before event resolution', async () => {
  const repositories = createInMemoryRepositoryBundle();

  await repositories.marketUniverse.upsertMarketUniverse([
    {
      provider_key: 'sgo',
      provider_event_id: 'mlb-event-754',
      provider_participant_id: 'MLB_PLAYER_754',
      provider_market_key: 'batting-hits-all-game-ou',
      sport_key: 'MLB',
      league_key: 'MLB',
      event_id: null,
      participant_id: null,
      market_type_id: 'player_batting_hits_ou',
      canonical_market_key: 'player_batting_hits_ou',
      current_line: 1.5,
      current_over_odds: -110,
      current_under_odds: -110,
      opening_line: 1.5,
      opening_over_odds: -110,
      opening_under_odds: -110,
      // Not what history says. The row names the market; its saved closing values are not trusted.
      closing_line: 2.5,
      closing_over_odds: -300,
      closing_under_odds: 240,
      fair_over_prob: null,
      fair_under_prob: null,
      is_stale: false,
      last_offer_snapshot_at: '2026-04-24T18:55:00.000Z',
    },
  ]);
  await repositories.events.upsertByExternalId({
    externalId: 'mlb-event-754', sportId: 'MLB', eventName: 'Linked Game mlb-event-754', eventDate: '2026-04-24', status: 'scheduled', metadata: { starts_at: '2026-04-24T23:00:00.000Z' },
  });
  await repositories.providerOffers.upsertBatch([{
    providerKey: 'sgo', providerEventId: 'mlb-event-754', providerMarketKey: 'batting-hits-all-game-ou', providerParticipantId: 'MLB_PLAYER_754',
    sportKey: 'MLB', line: 1.5, overOdds: -135, underOdds: 115, devigMode: 'PAIRED', isOpening: false, isClosing: false,
    snapshotAt: '2026-04-24T22:55:00.000Z', idempotencyKey: 'mlb-event-754:current', bookmakerKey: null,
  }]);
  const [universe] = await repositories.marketUniverse.listForScan(1);
  assert.ok(universe);

  const outcome = await computeCLVOutcome(
    {
      id: 'pick-provenance-754',
      submission_id: 'sub-provenance-754',
      participant_id: null,
      player_id: null,
      capper_id: null,
      market_type_id: 'player_batting_hits_ou',
      sport_id: 'MLB',
      market: 'player_batting_hits_ou',
      selection: 'Over 1.5',
      line: 1.5,
      odds: -120,
      stake_units: 1,
      confidence: 0.7,
      source: 'board-construction',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 91,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-24T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-24T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { marketUniverseId: universe.id, scoredCandidateId: 'candidate-754' },
      created_at: '2026-04-24T20:00:00.000Z',
      updated_at: '2026-04-24T20:05:00.000Z',
    },
    repositories,
  );

  assert.equal(outcome.status, 'computed');
  assert.equal(outcome.resolvedMarketKey, 'batting-hits-all-game-ou');
  assert.equal(outcome.result?.closingOdds, -135);
  assert.equal(typeof outcome.result?.clvRaw, 'number');
});

test('computeCLVOutcome resolves provider market from market_type_id before legacy pick.market', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const resolvedAliases: string[] = [];
  repositories.providerOffers.resolveProviderMarketKey = async (canonicalKey, provider) => {
    resolvedAliases.push(`${provider}:${canonicalKey}`);
    return canonicalKey === 'game_total_ou' && provider === 'sgo'
      ? 'points-all-game-ou'
      : null;
  };

  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-mlb-total',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'MLB',
      line: 8.5,
      overOdds: -102,
      underOdds: -118,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-04-24T22:45:00.000Z',
      idempotencyKey: 'mlb-total-closing',
      bookmakerKey: null,
    },
  ]);

  const outcome = await computeCLVOutcome(
    {
      id: 'pick-mlb-total',
      submission_id: 'submission-mlb-total',
      participant_id: null,
      player_id: null,
      capper_id: null,
      market_type_id: 'game_total_ou',
      sport_id: 'MLB',
      market: 'totals',
      selection: 'Over 8.5',
      line: 8.5,
      odds: -110,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 91,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-24T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-24T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: {},
      created_at: '2026-04-24T20:00:00.000Z',
      updated_at: '2026-04-24T20:05:00.000Z',
    },
    repositories,
    {
      preResolvedContext: {
        providerEventId: 'evt-mlb-total',
        eventStartTime: '2026-04-24T23:00:00.000Z',
        participantExternalId: null,
      },
    },
  );

  assert.equal(outcome.status, 'computed');
  assert.equal(outcome.resolvedMarketKey, 'points-all-game-ou');
  assert.deepEqual(resolvedAliases, ['sgo:game_total_ou']);
  assert.equal(outcome.result?.providerKey, 'sgo');
});

test('UTV2-1264: game total resolves event-scoped closing odds from metadata.eventId', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.resolveProviderMarketKey = async (canonicalKey, provider) =>
    canonicalKey === 'game_total_ou' && provider === 'sgo'
      ? 'points-all-game-ou'
      : null;

  const event = await repositories.events.upsertByExternalId({
    externalId: 'sgo-game-total-event',
    sportId: 'NBA',
    eventName: 'Boston Celtics vs. New York Knicks',
    eventDate: '2026-06-20',
    status: 'scheduled',
    metadata: { starts_at: '2026-06-20T23:30:00.000Z' },
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'sgo-game-total-event',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 220.5,
      overOdds: -115,
      underOdds: -105,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-06-20T23:25:00.000Z',
      idempotencyKey: 'game-total-closing',
      bookmakerKey: null,
    },
  ]);

  const outcome = await computeCLVOutcome(
    makeGameTotalPick({ metadata: { eventId: event.id } }),
    repositories,
  );

  assert.equal(outcome.status, 'computed');
  assert.equal(outcome.resolvedMarketKey, 'points-all-game-ou');
  assert.equal(outcome.result?.closingOdds, -115);
  assert.equal(outcome.result?.closingLine, 220.5);
  assert.equal(outcome.resolvedClosingLine?.provider_event_id, 'sgo-game-total-event');
  assert.equal(outcome.resolvedClosingLine?.provider_participant_id, null);
});

test('UTV2-1264: game total resolves providerEventId without a local event row', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.resolveProviderMarketKey = async () => 'points-all-game-ou';
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'sgo-retained-provider-event',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 220.5,
      overOdds: -107,
      underOdds: -113,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-06-20T23:25:00.000Z',
      idempotencyKey: 'retained-provider-event-closing',
      bookmakerKey: null,
    },
  ]);

  const outcome = await computeCLVOutcome(
    makeGameTotalPick({
      metadata: {
        providerEventId: 'sgo-retained-provider-event',
        eventStartTime: '2026-06-20T23:30:00.000Z',
      },
    }),
    repositories,
  );

  assert.equal(outcome.status, 'computed');
  assert.equal(outcome.result?.closingOdds, -107);
  assert.equal(
    outcome.resolvedClosingLine?.provider_event_id,
    'sgo-retained-provider-event',
  );
});

test('UTV2-1264: game total never uses an offer captured after retained event start', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.resolveProviderMarketKey = async () => 'points-all-game-ou';
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'sgo-cutoff-event',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 220.5,
      overOdds: -105,
      underOdds: -115,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-06-20T23:29:00.000Z',
      idempotencyKey: 'pre-start-closing',
      bookmakerKey: null,
    },
    {
      providerKey: 'sgo',
      providerEventId: 'sgo-cutoff-event',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 224.5,
      overOdds: -125,
      underOdds: 105,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-06-20T23:31:00.000Z',
      idempotencyKey: 'post-start-offer',
      bookmakerKey: null,
    },
  ]);

  const outcome = await computeCLVOutcome(
    makeGameTotalPick({
      metadata: {
        providerEventId: 'sgo-cutoff-event',
        eventStartTime: '2026-06-20T23:30:00.000Z',
      },
    }),
    repositories,
  );

  assert.equal(outcome.status, 'computed');
  assert.equal(outcome.result?.closingOdds, -105);
  assert.equal(outcome.result?.closingLine, 220.5);
  assert.equal(outcome.result?.closingSnapshotAt, '2026-06-20T23:29:00.000Z');
});

test('UTV2-1264: game total disambiguates same-day events by exact retained start', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.resolveProviderMarketKey = async () => 'points-all-game-ou';

  await repositories.events.upsertByExternalId({
    externalId: 'sgo-series-game-one',
    sportId: 'MLB',
    eventName: 'Chicago Cubs vs. St. Louis Cardinals',
    eventDate: '2026-06-21',
    status: 'completed',
    metadata: { starts_at: '2026-06-21T17:20:00.000Z' },
  });
  await repositories.events.upsertByExternalId({
    externalId: 'sgo-series-game-two',
    sportId: 'MLB',
    eventName: 'Chicago Cubs vs. St. Louis Cardinals',
    eventDate: '2026-06-21',
    status: 'scheduled',
    metadata: { starts_at: '2026-06-21T18:20:00.000Z' },
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'sgo-series-game-two',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'MLB',
      line: 8.5,
      overOdds: -108,
      underOdds: -112,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-06-21T18:15:00.000Z',
      idempotencyKey: 'series-game-two-closing',
      bookmakerKey: null,
    },
  ]);

  const outcome = await computeCLVOutcome(
    makeGameTotalPick({
      id: 'pick-series-game-two',
      sport_id: 'MLB',
      selection: 'Under 8.5',
      line: 8.5,
      metadata: {
        eventName: 'Chicago Cubs vs. St. Louis Cardinals',
        eventStartTime: '2026-06-21T18:20:00.000Z',
      },
    }),
    repositories,
  );

  assert.equal(outcome.status, 'computed');
  assert.equal(outcome.result?.closingOdds, -112);
  assert.equal(outcome.resolvedClosingLine?.provider_event_id, 'sgo-series-game-two');
});

test('UTV2-1264: legacy game-total thesis links to the exact matchup on its own date, never the nearest', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.resolveProviderMarketKey = async () => 'points-all-game-ou';

  await repositories.events.upsertByExternalId({
    externalId: 'sgo-pirates-rangers-april-22',
    sportId: 'MLB',
    eventName: 'Pittsburgh Pirates vs. Texas Rangers',
    eventDate: '2026-04-22',
    status: 'completed',
    metadata: { starts_at: '2026-04-23T00:05:00.000Z' },
  });
  await repositories.events.upsertByExternalId({
    externalId: 'sgo-pirates-rangers-april-23',
    sportId: 'MLB',
    eventName: 'Pittsburgh Pirates vs. Texas Rangers',
    eventDate: '2026-04-23',
    status: 'scheduled',
    metadata: { starts_at: '2026-04-24T00:05:00.000Z' },
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'sgo-pirates-rangers-april-22',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'MLB',
      line: 8.5,
      overOdds: -102,
      underOdds: -118,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-04-23T00:00:00.000Z',
      idempotencyKey: 'legacy-game-total-closing',
      bookmakerKey: null,
    },
  ]);

  const pickWith = (metadata: Record<string, unknown>) =>
    makeGameTotalPick({
      id: 'pick-legacy-game-total',
      sport_id: 'MLB',
      market: 'totals',
      selection: 'Over 4.5',
      line: 4.5,
      odds: -102,
      metadata: {
        thesis: 'Pittsburgh Pirates vs. Texas Rangers totals over 4.5 — game play',
        ...metadata,
      },
      created_at: '2026-04-23T00:55:55.660Z',
    });
  const undated = await computeCLVOutcome(pickWith({}), repositories);
  assert.equal(undated.status, 'missing_event_context');

  const outcome = await computeCLVOutcome(pickWith({ date: '2026-04-22' }), repositories);

  // WORK-2026121563 rule 4: the right game's close is found, but at 8.5 it is not the close of a 4.5 pick.
  assert.equal(outcome.status, 'closing_line_moved');
  assert.equal(outcome.result, null);
  assert.equal(outcome.resolvedClosingLine?.over_odds, -102);
  assert.deepEqual(outcome.lineComparison, { pickLine: 4.5, closingLine: 8.5 });
  assert.equal(
    outcome.resolvedClosingLine?.provider_event_id,
    'sgo-pirates-rangers-april-22',
  );
});

const TEAMS_MEET_AGAIN = 'Boston Celtics @ Milwaukee Bucks';

/** The same two teams meet in November, and twice on 10 January. Each game has its own closing line. */
async function seedRepeatedMeetings() {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.resolveProviderMarketKey = async (key) => key;
  const add = (externalId: string, participantType: 'player' | 'team') =>
    repositories.participants.upsertByExternalId({
      externalId,
      displayName: externalId,
      participantType,
      sport: 'NBA',
      league: 'NBA',
      metadata: {},
    });
  const player = await add('PLAYER', 'player');
  const team = await add('TEAM', 'team');
  const games: Record<string, string> = {};
  for (const [game, startsAt, line] of [
    ['november', '2026-11-08T23:30:00.000Z', 27.5],
    ['january', '2027-01-10T18:00:00.000Z', 30.5],
    ['evening', '2027-01-11T00:30:00.000Z', 33.5],
  ] as const) {
    const event = await repositories.events.upsertByExternalId({
      externalId: game,
      sportId: 'NBA',
      eventName: TEAMS_MEET_AGAIN,
      eventDate: game === 'november' ? '2026-11-08' : '2027-01-10',
      status: 'completed',
      metadata: { starts_at: startsAt },
    });
    games[game] = event.id;
    for (const [participant, role] of [[player, 'competitor'], [team, 'home']] as const)
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId: participant.id, role });
    await repositories.providerOffers.upsertBatch(
      (['points-all-game-ou', 'game_total_ou', 'points-all-game-ml'] as const).map((market) => ({
        providerKey: 'sgo',
        providerEventId: game,
        providerMarketKey: market,
        providerParticipantId: market === 'points-all-game-ou' ? 'PLAYER' : null,
        sportKey: 'NBA',
        line,
        overOdds: -110,
        underOdds: -110,
        devigMode: 'PAIRED' as const,
        isOpening: false,
        isClosing: true,
        snapshotAt: new Date(Date.parse(startsAt) - 600_000).toISOString(),
        idempotencyKey: `${game}:${market}`,
        bookmakerKey: null,
      })),
    );
  }
  return { repositories, games, player, team };
}

const JANUARY = { date: '2027-01-10' };
const AFTERNOON = { ...JANUARY, eventStartTime: '2027-01-10T18:00:00.000Z' };
for (const [label, build, expected] of [
  ['the name and date of the first meeting', () => ({ date: '2026-11-08' }), 'november'],
  ['the only game that day, whose start has moved', () => ({ date: '2026-11-08', eventStartTime: '2026-11-08T23:45:00.000Z' }), 'november'],
  ['the exact start of a later meeting', () => AFTERNOON, 'january'],
  ['the exact start of the second game that day', () => ({ ...JANUARY, eventStartTime: '2027-01-11T00:30:00.000Z' }), 'evening'],
  ['a saved game id', (games) => ({ eventId: games['evening'] }), 'evening'],
  ['a saved game id and its date', (games) => ({ ...JANUARY, eventId: games['evening'] }), 'evening'],
  ['two games that day and no start time', () => JANUARY, null],
  ['two games that day and a start time neither has', () => ({ ...JANUARY, eventStartTime: '2027-01-10T21:00:00.000Z' }), null],
  ['a day without a game', () => ({ date: '2026-12-25' }), null],
  ['no date', () => ({}), null],
  ["a saved game id on another day than the pick's", (games) => ({ ...JANUARY, eventId: games['november'] }), null],
  ['an id filled in from the name, with two games that day', (games) => ({ ...JANUARY, eventId: games['january'], eventIdSource: 'event_name' }), null],
  ['an id filled in from the name, with the exact start', (games) => ({ ...AFTERNOON, eventId: games['january'], eventIdSource: 'event_name' }), 'january'],
] as Array<[string, (games: Record<string, string>) => Record<string, unknown>, string | null]>) {
  test(`WORK-2026121582: when teams meet again, the closing price is the pick's own or none (${label})`, async () => {
    const { repositories, games, player, team } = await seedRepeatedMeetings();
    const metadata = { eventName: TEAMS_MEET_AGAIN, ...build(games) };
    const base = { sport_id: 'NBA', created_at: '2026-11-07T20:00:00.000Z', odds: -110 };
    const picks = {
      player: makeGameTotalPick({
        ...base,
        participant_id: player.id,
        market_type_id: null,
        market: 'points-all-game-ou',
        selection: 'Over 27.5',
        line: 27.5,
        metadata,
      }),
      total: makeGameTotalPick({ ...base, metadata }),
      moneyline: makeGameTotalPick({
        ...base,
        participant_id: team.id,
        market_type_id: null,
        market: 'moneyline',
        selection: 'Milwaukee Bucks',
        line: null,
        metadata: { ...metadata, teamId: team.id },
      }),
    };
    for (const [kind, pick] of Object.entries(picks)) {
      const outcome = await computeCLVOutcome(pick, repositories);
      assert.equal(outcome.resolvedClosingLine?.provider_event_id ?? null, expected, `${kind}: ${outcome.status}`);
      if (expected === null) assert.equal(outcome.status, 'missing_event_context', kind);
    }
  });
}

for (const [label, stored, metadata, expected] of [
  ['stored under another name', true, {}, 'renamed'],
  ['not stored, with a start time', false, { eventStartTime: '2026-11-09T00:30:00.000Z' }, 'renamed'],
  ['not stored, no start time', false, {}, null],
  ["stored, with another game's id filled in from the name", true, { eventIdSource: 'event_name' }, 'renamed'],
] as const) {
  test(`WORK-2026121582: a game total uses the feed's game id before the name (${label})`, async () => {
    const { repositories, games } = await seedRepeatedMeetings();
    if (stored)
      await repositories.events.upsertByExternalId({
        externalId: 'renamed',
        sportId: 'NBA',
        eventName: 'Celtics at Bucks',
        eventDate: '2026-11-08',
        status: 'completed',
        metadata: { starts_at: '2026-11-09T00:30:00.000Z' },
      });
    await repositories.providerOffers.upsertBatch([
      {
        providerKey: 'sgo',
        providerEventId: 'renamed',
        providerMarketKey: 'game_total_ou',
        providerParticipantId: null,
        sportKey: 'NBA',
        line: 35.5,
        overOdds: -110,
        underOdds: -110,
        devigMode: 'PAIRED',
        isOpening: false,
        isClosing: true,
        snapshotAt: '2026-11-09T00:20:00.000Z',
        idempotencyKey: 'renamed:game_total_ou',
        bookmakerKey: null,
      },
    ]);
    const outcome = await computeCLVOutcome(
      makeGameTotalPick({
        sport_id: 'NBA',
        odds: -110,
        metadata: {
          eventName: TEAMS_MEET_AGAIN,
          date: '2026-11-08',
          providerEventId: 'renamed',
          ...metadata,
          ...('eventIdSource' in metadata ? { eventId: games['november'] } : {}),
        },
      }),
      repositories,
    );
    assert.equal(outcome.resolvedClosingLine?.provider_event_id ?? null, expected, outcome.status);
  });
}

test('WORK-2026121582: a pick whose own game has no feed id never takes the price of another game that day', async () => {
  const { repositories, player } = await seedRepeatedMeetings();
  const own = await repositories.events.upsertByExternalId({
    externalId: '',
    sportId: 'NBA',
    eventName: TEAMS_MEET_AGAIN,
    eventDate: '2026-11-08',
    status: 'completed',
    metadata: {},
  });
  await repositories.eventParticipants.upsert({ eventId: own.id, participantId: player.id, role: 'competitor' });
  const outcome = await computeCLVOutcome(
    makeGameTotalPick({
      participant_id: player.id,
      market_type_id: null,
      market: 'points-all-game-ou',
      metadata: { eventName: TEAMS_MEET_AGAIN, date: '2026-11-08' },
    }),
    repositories,
  );
  assert.equal(outcome.status, 'missing_event_context');
});

test('UTV2-1264: game total fails closed when event-name linkage is ambiguous', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.events.upsertByExternalId({
    externalId: 'sgo-ambiguous-one',
    sportId: 'MLB',
    eventName: 'Los Angeles Dodgers vs. San Francisco Giants',
    eventDate: '2026-06-20',
    status: 'completed',
    metadata: { starts_at: '2026-06-20T20:00:00.000Z' },
  });
  await repositories.events.upsertByExternalId({
    externalId: 'sgo-ambiguous-two',
    sportId: 'MLB',
    eventName: 'Los Angeles Dodgers vs. San Francisco Giants',
    eventDate: '2026-06-21',
    status: 'scheduled',
    metadata: { starts_at: '2026-06-21T20:00:00.000Z' },
  });

  const outcome = await computeCLVOutcome(
    makeGameTotalPick({
      id: 'pick-ambiguous-game-total',
      sport_id: 'MLB',
      metadata: { eventName: 'Los Angeles Dodgers vs. San Francisco Giants' },
      created_at: '2026-06-21T08:00:00.000Z',
    }),
    repositories,
  );

  assert.equal(outcome.result, null);
  assert.equal(outcome.status, 'missing_event_context');
});

test('UTV2-1264: without a price in history, a saved market-universe close is not used', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.resolveProviderMarketKey = async () => 'points-all-game-ou';
  repositories.providerOffers.findClosingLine = async () => null;
  repositories.marketUniverse.findClosingLineByProviderKey = async () => ({
    closing_line: 219.5, closing_over_odds: -104, closing_under_odds: -116, provider_key: 'sgo', last_offer_snapshot_at: '2026-06-22T22:55:00.000Z',
  });

  const event = await repositories.events.upsertByExternalId({
    externalId: 'sgo-market-universe-event',
    sportId: 'NBA',
    eventName: 'Indiana Pacers vs. Oklahoma City Thunder',
    eventDate: '2026-06-22',
    status: 'scheduled',
    metadata: { starts_at: '2026-06-22T23:00:00.000Z' },
  });
  const outcome = await computeCLVOutcome(
    makeGameTotalPick({
      id: 'pick-market-universe-fallback',
      metadata: { eventId: event.id },
    }),
    repositories,
  );

  assert.equal(outcome.status, 'missing_closing_line');
  assert.equal(outcome.result, null);
});

test('UTV2-1264: points-all-game player prop is not reinterpreted as a game total', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const event = await repositories.events.upsertByExternalId({
    externalId: 'sgo-player-points-event',
    sportId: 'NBA',
    eventName: 'Player Points Collision Game',
    eventDate: '2026-06-20',
    status: 'scheduled',
    metadata: { starts_at: '2026-06-20T23:30:00.000Z' },
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'sgo-player-points-event',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: 220.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-06-20T23:25:00.000Z',
      idempotencyKey: 'event-total-that-must-not-match-player-prop',
      bookmakerKey: null,
    },
  ]);

  const outcome = await computeCLVOutcome(
    makeGameTotalPick({
      id: 'pick-player-points-collision',
      market: 'player_points_ou',
      selection: 'Over 24.5',
      line: 24.5,
      participant_id: null,
      metadata: { eventId: event.id, player: 'Unresolved Player' },
    }),
    repositories,
  );

  assert.equal(outcome.result, null);
  assert.equal(outcome.status, 'missing_event_context');
});

test('computeAndAttachCLV returns a positive CLV result when pick beats the closing line', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_1',
    displayName: 'Player One',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-1',
    sportId: 'NBA',
    eventName: 'Player One vs. Defense',
    eventDate: '2026-03-26',
    status: 'scheduled',
    metadata: {
      starts_at: '2026-03-26T23:30:00.000Z',
    },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_1',
      sportKey: 'NBA',
      line: 24.5,
      overOdds: 110,
      underOdds: -130,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-26T23:20:00.000Z',
      idempotencyKey: 'clv-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-clv-1',
      submission_id: 'submission-clv-1',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'points-all-game-ou',
      selection: 'Over 24.5',
      line: 24.5,
      odds: -105,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 91,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-03-26T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-03-26T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: {
        eventName: 'Player One vs. Defense',
        date: '2026-03-26',
      },
      created_at: '2026-03-26T20:00:00.000Z',
      updated_at: '2026-03-26T20:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result);
  assert.equal(result.providerKey, 'sgo');
  assert.equal(result.closingOdds, 110);
  // WORK-2026121563 rule 1: +110 closes at 0.476190, below the pick's 0.512195, so the pick did not beat it.
  assert.equal(result.beatsClosingLine, false);
  assert.equal(result.clvRaw, -0.036005);
  assert.equal(result.clvVersion, 2);
});

test('computeAndAttachCLV gives no CLV when only the date of the game is known', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_2',
    displayName: 'Player Two',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-2',
    sportId: 'NBA',
    eventName: 'Fallback Event',
    eventDate: '2026-03-27',
    status: 'scheduled',
    metadata: {},
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-2',
      providerMarketKey: 'assists-all-game-ou',
      providerParticipantId: 'PLAYER_2',
      sportKey: 'NBA',
      line: 8.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-27T23:45:00.000Z',
      idempotencyKey: 'fallback-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-clv-2',
      submission_id: 'submission-clv-2',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'assists-all-game-ou',
      selection: 'Under 8.5',
      line: 8.5,
      odds: -110,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 88,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-03-27T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-03-27T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { date: '2026-03-27' },
      created_at: '2026-03-27T20:00:00.000Z',
      updated_at: '2026-03-27T20:05:00.000Z',
    },
    repositories,
  );

  // The end of the day used to stand in for the start, so a price from during the game could win.
  assert.equal(result, null);
});

test('computeAndAttachCLV logs market mismatches and returns null', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const warnings: string[] = [];
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_3',
    displayName: 'Player Three',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-3',
    sportId: 'NBA',
    eventName: 'Mismatch Event',
    eventDate: '2026-03-28',
    status: 'scheduled',
    metadata: {
      starts_at: '2026-03-28T23:00:00.000Z',
    },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-3',
      providerMarketKey: 'rebounds-all-game-ou',
      providerParticipantId: 'PLAYER_3',
      sportKey: 'NBA',
      line: 9.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-28T22:50:00.000Z',
      idempotencyKey: 'mismatch-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-clv-3',
      submission_id: 'submission-clv-3',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'assists-all-game-ou',
      selection: 'Over 8.5',
      line: 8.5,
      odds: -105,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 88,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-03-28T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-03-28T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { date: '2026-03-28' },
      created_at: '2026-03-28T20:00:00.000Z',
      updated_at: '2026-03-28T20:05:00.000Z',
    },
    repositories,
    {
      logger: {
        warn(message: string) {
          warnings.push(message);
        },
      },
    },
  );

  assert.equal(result, null);
  // Two warnings: market-mismatch string (from resolveAvailableMarkets) +
  // structured CLV skip object (from computeAndAttachCLV).
  assert.equal(warnings.length, 2);
  const marketMismatchWarning = warnings.find((w) => typeof w === 'string' && /market mismatch/i.test(w));
  assert.ok(marketMismatchWarning, 'expected a market-mismatch warning string');
});

test('computeCLVOutcome returns missing_closing_line diagnostics with available markets', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_3',
    displayName: 'Player Three',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-3',
    sportId: 'NBA',
    eventName: 'Mismatch Event',
    eventDate: '2026-03-28',
    status: 'scheduled',
    metadata: {
      starts_at: '2026-03-28T23:00:00.000Z',
    },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-3',
      providerMarketKey: 'rebounds-all-game-ou',
      providerParticipantId: 'PLAYER_3',
      sportKey: 'NBA',
      line: 9.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-28T22:50:00.000Z',
      idempotencyKey: 'mismatch-offer-1',
      bookmakerKey: null,
    },
  ]);

  const outcome = await computeCLVOutcome(
    {
      id: 'pick-clv-3',
      submission_id: 'submission-clv-3',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'assists-all-game-ou',
      selection: 'Over 8.5',
      line: 8.5,
      odds: -105,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 88,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-03-28T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-03-28T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { date: '2026-03-28' },
      created_at: '2026-03-28T20:00:00.000Z',
      updated_at: '2026-03-28T20:05:00.000Z',
    },
    repositories,
  );

  assert.equal(outcome.result, null);
  assert.equal(outcome.status, 'missing_closing_line');
  assert.equal(outcome.resolvedMarketKey, 'assists-all-game-ou');
  assert.deepEqual(outcome.availableMarkets, ['rebounds-all-game-ou']);
});

test('market-mismatch diagnostic reads only the event-scoped, partition-prunable offer window', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_3',
    displayName: 'Player Three',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-3',
    sportId: 'NBA',
    eventName: 'Mismatch Event',
    eventDate: '2026-03-28',
    status: 'scheduled',
    metadata: {
      starts_at: '2026-03-28T23:00:00.000Z',
    },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-3',
      providerMarketKey: 'rebounds-all-game-ou',
      providerParticipantId: 'PLAYER_3',
      sportKey: 'NBA',
      line: 9.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-28T22:50:00.000Z',
      idempotencyKey: 'mismatch-offer-1',
      bookmakerKey: null,
    },
    {
      providerKey: 'sgo',
      providerEventId: 'evt-other',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_3',
      sportKey: 'NBA',
      line: 20.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-28T22:40:00.000Z',
      idempotencyKey: 'mismatch-offer-other-event',
      bookmakerKey: null,
    },
    {
      providerKey: 'sgo',
      providerEventId: 'evt-3',
      providerMarketKey: 'steals-all-game-ou',
      providerParticipantId: 'PLAYER_3',
      sportKey: 'NBA',
      line: 1.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-28T23:30:00.000Z',
      idempotencyKey: 'mismatch-offer-after-start',
      bookmakerKey: null,
    },
    {
      // Same event, before start, but 31 days out: only the 30-day lower bound
      // of the scope keeps it out (the diagnostic's own snapshot_at <= start
      // filter would admit it).
      providerKey: 'sgo',
      providerEventId: 'evt-3',
      providerMarketKey: 'blocks-all-game-ou',
      providerParticipantId: 'PLAYER_3',
      sportKey: 'NBA',
      line: 0.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-02-25T23:00:00.000Z',
      idempotencyKey: 'mismatch-offer-31-days-before',
      bookmakerKey: null,
    },
  ]);

  const scopes: unknown[] = [];
  const unscopedListByProvider = repositories.providerOffers.listByProvider.bind(
    repositories.providerOffers,
  );
  repositories.providerOffers.listByProvider = async (providerKey, scope) => {
    scopes.push({ providerKey, scope });
    return unscopedListByProvider(providerKey, scope);
  };

  const outcome = await computeCLVOutcome(
    {
      id: 'pick-clv-3-scoped',
      submission_id: 'submission-clv-3-scoped',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'assists-all-game-ou',
      selection: 'Over 8.5',
      line: 8.5,
      odds: -105,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 88,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-03-28T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-03-28T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { date: '2026-03-28' },
      created_at: '2026-03-28T20:00:00.000Z',
      updated_at: '2026-03-28T20:05:00.000Z',
    },
    repositories,
  );

  assert.equal(outcome.result, null);
  assert.equal(outcome.status, 'missing_closing_line');
  assert.equal(outcome.resolvedMarketKey, 'assists-all-game-ou');
  assert.deepEqual(outcome.availableMarkets, ['rebounds-all-game-ou']);
  assert.deepEqual(scopes, [
    {
      providerKey: 'sgo',
      scope: {
        providerEventId: 'evt-3',
        snapshotAtOrAfter: '2026-02-26T23:00:00.000Z',
        snapshotAtOrBefore: '2026-03-28T23:00:00.000Z',
      },
    },
  ]);
});

function scopedOfferInput(
  idempotencyKey: string,
  providerEventId: string,
  snapshotAt: string | null,
) {
  return {
    providerKey: 'sgo',
    providerEventId,
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: 'PLAYER_SCOPE',
    sportKey: 'NBA',
    line: 20.5,
    overOdds: -110,
    underOdds: -110,
    devigMode: 'PAIRED' as const,
    isOpening: false,
    isClosing: false,
    // A null snapshot_at is not a valid upsert input; the cast lets the test
    // pin how the scoped read treats a malformed row.
    snapshotAt: snapshotAt as string,
    idempotencyKey,
    bookmakerKey: null,
  };
}

test('in-memory listByProvider with an event scope keeps only that event inside the inclusive snapshot_at window', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    scopedOfferInput('at-lower-bound', 'evt-scope', '2026-03-01T00:00:00.000Z'),
    scopedOfferInput('inside-window', 'evt-scope', '2026-03-15T12:00:00.000Z'),
    scopedOfferInput('at-upper-bound', 'evt-scope', '2026-03-31T00:00:00.000Z'),
    scopedOfferInput('before-window', 'evt-scope', '2026-02-28T23:59:59.999Z'),
    scopedOfferInput('after-window', 'evt-scope', '2026-03-31T00:00:00.001Z'),
    scopedOfferInput('other-event', 'evt-other', '2026-03-15T12:00:00.000Z'),
    scopedOfferInput('null-snapshot', 'evt-scope', null),
  ]);

  const scoped = await repositories.providerOffers.listByProvider('sgo', {
    providerEventId: 'evt-scope',
    snapshotAtOrAfter: '2026-03-01T00:00:00.000Z',
    snapshotAtOrBefore: '2026-03-31T00:00:00.000Z',
  });

  assert.deepEqual(
    scoped.map((offer) => offer.idempotency_key).sort(),
    ['at-lower-bound', 'at-upper-bound', 'inside-window'],
  );

  const unscoped = await repositories.providerOffers.listByProvider('sgo');
  assert.equal(unscoped.length, 7);
});

test('in-memory listByProvider compares scope bounds as instants, so a -04:00 offset bound is honoured', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    // 2026-03-28T23:00:00-04:00 is 2026-03-29T03:00:00Z.
    scopedOfferInput('at-offset-start', 'evt-offset', '2026-03-29T03:00:00.000Z'),
    scopedOfferInput('before-offset-start', 'evt-offset', '2026-03-29T02:59:59.999Z'),
    scopedOfferInput('after-offset-start', 'evt-offset', '2026-03-29T03:00:00.001Z'),
  ]);

  const scoped = await repositories.providerOffers.listByProvider('sgo', {
    providerEventId: 'evt-offset',
    snapshotAtOrAfter: '2026-02-26T23:00:00-04:00',
    snapshotAtOrBefore: '2026-03-28T23:00:00-04:00',
  });

  assert.deepEqual(
    scoped.map((offer) => offer.idempotency_key).sort(),
    ['at-offset-start', 'before-offset-start'],
  );
});

test('INIT-4.3.2: CLV is quarantined (missing_closing_line) when only opening line available — proxy removed', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_OL_1',
    displayName: 'Opening Line Player',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-opening-1',
    sportId: 'NBA',
    eventName: 'Bulls vs. Knicks',
    eventDate: '2026-02-01',
    status: 'completed',
    metadata: { starts_at: '2026-02-01T23:00:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });

  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-opening-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_OL_1',
      sportKey: 'NBA',
      line: 25.5,
      overOdds: -115,
      underOdds: -105,
      devigMode: 'PAIRED',
      isOpening: true,
      isClosing: false,
      snapshotAt: '2026-02-01T23:30:00.000Z',
      idempotencyKey: 'opening-line-offer-1',
      bookmakerKey: null,
    },
  ]);

  const outcome = await computeCLVOutcome(
    {
      id: 'pick-opening-1',
      submission_id: 'sub-opening-1',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'points-all-game-ou',
      selection: 'Opening Line Player Over 25.5',
      line: 25.5,
      odds: -110,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 75,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-02-01T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-02-01T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { eventName: 'Bulls vs. Knicks', date: '2026-02-01' },
      created_at: '2026-02-01T20:00:00.000Z',
      updated_at: '2026-02-01T20:05:00.000Z',
    },
    repositories,
  );

  assert.equal(outcome.status, 'missing_closing_line');
  assert.equal(outcome.result, null, 'CLV must be null (quarantined) when no verified closing source exists');
});

test('computeAndAttachCLV resolves participant from metadata.player when participant_id is null', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_META',
    displayName: 'Meta Player',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-meta',
    sportId: 'NBA',
    eventName: 'Meta Player vs. Defense',
    eventDate: '2026-03-29',
    status: 'scheduled',
    metadata: { starts_at: '2026-03-29T23:30:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-meta',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_META',
      sportKey: 'NBA',
      line: 20.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-03-29T23:00:00.000Z',
      idempotencyKey: 'meta-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-meta-1',
      submission_id: 'submission-meta-1',
      participant_id: null,           // ← intentionally null
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'points-all-game-ou',
      selection: 'Over 20.5',
      line: 20.5,
      odds: -105,
      stake_units: 1,
      confidence: 0.65,
      source: 'smart-form',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 85,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-03-29T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-03-29T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: {
        player: 'Meta Player',   // ← resolved from here
        sport: 'NBA',
        eventName: 'Meta Player vs. Defense',
        date: '2026-03-29',
      },
      created_at: '2026-03-29T20:00:00.000Z',
      updated_at: '2026-03-29T20:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result, 'CLV should be computed via metadata fallback when participant_id is null');
  assert.equal(result.providerKey, 'sgo');
});

test('computeAndAttachCLV returns null when metadata.player has no matching participant', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const result = await computeAndAttachCLV(
    {
      id: 'pick-no-participant',
      submission_id: 'sub-no-participant',
      participant_id: null,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'points-all-game-ou',
      selection: 'Over 25.5',
      line: 25.5,
      odds: -110,
      stake_units: 1,
      confidence: 0.6,
      source: 'smart-form',
      approval_status: 'approved',
      promotion_status: 'not-evaluated',
      promotion_target: null,
      promotion_score: null,
      promotion_reason: null,
      promotion_version: null,
      promotion_decided_at: null,
      promotion_decided_by: null,
      status: 'posted',
      posted_at: '2026-03-29T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { player: 'Unknown Player', date: '2026-03-29' },
      created_at: '2026-03-29T20:00:00.000Z',
      updated_at: '2026-03-29T20:05:00.000Z',
    },
    repositories,
  );

  assert.equal(result, null, 'CLV should be null when no participant matches');
});

test('computeAndAttachCLV resolves canonical pick.market to provider market key via alias', async () => {
  // Simulates the production case where pick.market = 'player_turnovers_ou' (canonical)
  // but provider_offers stores 'turnovers-all-game-ou' (SGO format).
  // resolveProviderMarketKey is stubbed to return the SGO key.
  const repositories = createInMemoryRepositoryBundle();

  // Stub alias resolution on the InMemory repo (which returns null by default)
  const originalResolve = repositories.providerOffers.resolveProviderMarketKey.bind(repositories.providerOffers);
  repositories.providerOffers.resolveProviderMarketKey = async (canonicalKey: string, provider: string) => {
    if (canonicalKey === 'player_turnovers_ou' && provider === 'sgo') {
      return 'turnovers-all-game-ou';
    }
    return originalResolve(canonicalKey, provider);
  };

  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'GARLAND_1_NBA',
    displayName: 'Darius Garland',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-alias-1',
    sportId: 'NBA',
    eventName: 'Cavaliers vs. Raptors',
    eventDate: '2026-01-10',
    status: 'completed',
    metadata: { starts_at: '2026-01-10T23:30:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-alias-1',
      providerMarketKey: 'turnovers-all-game-ou', // SGO format
      providerParticipantId: 'GARLAND_1_NBA',
      sportKey: 'NBA',
      line: 2.5,
      overOdds: -120,
      underOdds: 100,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-01-10T23:00:00.000Z',
      idempotencyKey: 'turnovers-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-alias-1',
      submission_id: 'sub-alias-1',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'player_turnovers_ou', // canonical format — must be resolved via alias
      selection: 'Darius Garland Under',
      line: 2.5,
      odds: -112,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 80,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-01-10T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-01-10T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { eventName: 'Cavaliers vs. Raptors', date: '2026-01-10' },
      created_at: '2026-01-10T20:00:00.000Z',
      updated_at: '2026-01-10T20:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result, 'CLV result should be non-null when alias resolves the market key');
  assert.equal(result.providerKey, 'sgo');
  assert.equal(result.closingOdds, 100); // under side (pick is Under)
});

test('INIT-4.3.2: computeAndAttachCLV returns null (quarantine) when only opening line exists — proxy removed', async () => {
  // Previously (UTV2-449): opening line was used as CLV proxy when Odds API is unavailable.
  // INIT-4.3.2 removes this path: CLV is null (quarantined) when no verified closing source exists.
  const repositories = createInMemoryRepositoryBundle();

  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_OL_1',
    displayName: 'Opening Line Player',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-opening-1',
    sportId: 'NBA',
    eventName: 'Bulls vs. Knicks',
    eventDate: '2026-02-01',
    status: 'completed',
    metadata: { starts_at: '2026-02-01T23:00:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });

  // Opening line ingested after game start — findClosingLine won't find it (after cutoff),
  // but findOpeningLine will (no before filter on opening line lookup).
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-opening-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_OL_1',
      sportKey: 'NBA',
      line: 25.5,
      overOdds: -115,
      underOdds: -105,
      devigMode: 'PAIRED',
      isOpening: true,
      isClosing: false,
      snapshotAt: '2026-02-01T23:30:00.000Z', // after game start at 23:00 — findClosingLine misses it
      idempotencyKey: 'opening-line-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-opening-1',
      submission_id: 'sub-opening-1',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'points-all-game-ou',
      selection: 'Opening Line Player Over 25.5',
      line: 25.5,
      odds: -110,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 75,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-02-01T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-02-01T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { eventName: 'Bulls vs. Knicks', date: '2026-02-01' },
      created_at: '2026-02-01T20:00:00.000Z',
      updated_at: '2026-02-01T20:05:00.000Z',
    },
    repositories,
  );

  assert.equal(result, null, 'CLV must be null (quarantined) — opening-line proxy is removed');
});

test('computeAndAttachCLV returns non-null CLV when closing line is found (proxy removed, no regression)', async () => {
  const repositories = createInMemoryRepositoryBundle();

  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_CL_1',
    displayName: 'Closing Line Player',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-closing-1',
    sportId: 'NBA',
    eventName: 'Heat vs. Celtics',
    eventDate: '2026-02-02',
    status: 'completed',
    metadata: { starts_at: '2026-02-02T23:00:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });

  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-closing-1',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_CL_1',
      sportKey: 'NBA',
      line: 22.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-02-02T22:30:00.000Z',
      idempotencyKey: 'closing-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-closing-1',
      submission_id: 'sub-closing-1',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'points-all-game-ou',
      selection: 'Closing Line Player Over 22.5',
      line: 22.5,
      odds: -108,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 78,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-02-02T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-02-02T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { eventName: 'Heat vs. Celtics', date: '2026-02-02' },
      created_at: '2026-02-02T20:00:00.000Z',
      updated_at: '2026-02-02T20:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result !== null, 'CLV should not be null when a closing line snapshot is available');
});

test('computeCLVOutcome computes CLV for smart-form abbreviated O/U selections', async () => {
  const cases = [
    { selection: 'O 20.5', expectedClosingOdds: -108, expectedSide: 'over' },
    { selection: 'U 20.5', expectedClosingOdds: -112, expectedSide: 'under' },
  ] as const;

  for (const { selection, expectedClosingOdds, expectedSide } of cases) {
    const repositories = createInMemoryRepositoryBundle();
    await repositories.providerOffers.upsertBatch([
      {
        providerKey: 'sgo',
        providerEventId: `evt-short-${expectedSide}`,
        providerMarketKey: 'points-all-game-ou',
        providerParticipantId: 'PLAYER_SHORT_OU',
        sportKey: 'NBA',
        line: 20.5,
        overOdds: -108,
        underOdds: -112,
        devigMode: 'PAIRED',
        isOpening: false,
        isClosing: false,
        snapshotAt: '2026-04-01T22:30:00.000Z',
        idempotencyKey: `short-ou-offer-${expectedSide}`,
        bookmakerKey: null,
      },
    ]);

    const outcome = await computeCLVOutcome(
      {
        id: `pick-short-${expectedSide}`,
        submission_id: `sub-short-${expectedSide}`,
        participant_id: null,
        player_id: null,
        capper_id: null,
        market_type_id: null,
        sport_id: null,
        market: 'points-all-game-ou',
        selection,
        line: 20.5,
        odds: -105,
        stake_units: 1,
        confidence: 0.7,
        source: 'smart-form',
        approval_status: 'approved',
        promotion_status: 'qualified',
        promotion_target: 'best-bets',
        promotion_score: 82,
        promotion_reason: 'test',
        promotion_version: 'v1',
        promotion_decided_at: '2026-04-01T20:00:00.000Z',
        promotion_decided_by: 'api',
        status: 'posted',
        posted_at: '2026-04-01T20:05:00.000Z',
        settled_at: null,
        idempotency_key: null,
        metadata: { date: '2026-04-01' },
        created_at: '2026-04-01T20:00:00.000Z',
        updated_at: '2026-04-01T20:05:00.000Z',
      },
      repositories,
      {
        preResolvedContext: {
          providerEventId: `evt-short-${expectedSide}`,
          eventStartTime: '2026-04-01T23:00:00.000Z',
          participantExternalId: 'PLAYER_SHORT_OU',
        },
      },
    );

    assert.equal(outcome.status, 'computed');
    assert.notEqual(outcome.status, 'missing_selection_side');
    assert.ok(outcome.result, `${selection} should produce a CLV result`);
    assert.equal(outcome.result.closingOdds, expectedClosingOdds);
    assert.equal(typeof outcome.result.clvRaw, 'number');
  }
});

// ── UTV2-715: moneyline CLV ────────────────────────────────────────────────

test('WORK-2026121563 AC2: computeAndAttachCLV computes CLV for home-team moneyline pick using over_odds column', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const team = await repositories.participants.upsertByExternalId({
    externalId: 'TEAM_LAL',
    displayName: 'Lakers',
    participantType: 'team',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-ml-1',
    sportId: 'NBA',
    eventName: 'Lakers vs. Heat',
    eventDate: '2026-04-21',
    status: 'scheduled',
    metadata: { starts_at: '2026-04-21T23:30:00.000Z' },
  });
  // Lakers are home team — role: 'home'
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: team.id,
    role: 'home',
  });
  // Moneyline offer: over_odds = home (Lakers), under_odds = away (Heat)
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-ml-1',
      providerMarketKey: 'points-all-game-ml',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: null,
      overOdds: -150,
      underOdds: 130,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-21T23:20:00.000Z',
      idempotencyKey: 'ml-offer-home',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-ml-home',
      submission_id: 'sub-ml-home',
      participant_id: team.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'moneyline',
      selection: 'Lakers',
      line: null,
      odds: -130,
      stake_units: 1,
      confidence: 0.6,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 80,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-21T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-21T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { sport: 'NBA', eventName: 'Lakers vs. Heat', date: '2026-04-21' },
      created_at: '2026-04-21T20:00:00.000Z',
      updated_at: '2026-04-21T20:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result, 'moneyline pick should produce a CLV result');
  // pick at -130 vs closing -150: closing overFair ~58% > pickImplied ~56.5% → negative CLV
  assert.equal(result.closingOdds, -150);
  // WORK-2026121563 rule 1: Home -130 (0.565217) closing at -150 (0.600000) beat the close.
  assert.equal(result.beatsClosingLine, true);
  assert.equal(result.clvRaw, 0.034783);
});

test('WORK-2026121563 AC2: computeAndAttachCLV computes CLV for away-team moneyline pick using under_odds column', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const team = await repositories.participants.upsertByExternalId({
    externalId: 'TEAM_MIA',
    displayName: 'Heat',
    participantType: 'team',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-ml-2',
    sportId: 'NBA',
    eventName: 'Lakers vs. Heat',
    eventDate: '2026-04-21',
    status: 'scheduled',
    metadata: { starts_at: '2026-04-21T23:30:00.000Z' },
  });
  // Heat are away team — role: 'away'
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: team.id,
    role: 'away',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-ml-2',
      providerMarketKey: 'points-all-game-ml',
      providerParticipantId: null,
      sportKey: 'NBA',
      line: null,
      overOdds: -150,
      underOdds: 130,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-21T23:20:00.000Z',
      idempotencyKey: 'ml-offer-away',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-ml-away',
      submission_id: 'sub-ml-away',
      participant_id: team.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'moneyline',
      selection: 'Heat',
      line: null,
      odds: 115,
      stake_units: 1,
      confidence: 0.55,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 78,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-21T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-21T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { sport: 'NBA', eventName: 'Lakers vs. Heat', date: '2026-04-21' },
      created_at: '2026-04-21T20:00:00.000Z',
      updated_at: '2026-04-21T20:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result, 'away moneyline pick should produce a CLV result');
  // pick at +115 vs closing +130: pickImplied ~46.5% > underFair ~42% → positive CLV
  assert.equal(result.closingOdds, 130);
  // WORK-2026121563 rule 1: Away +115 (0.465116) closing at +130 (0.434783) did not beat the close.
  assert.equal(result.beatsClosingLine, false);
  assert.equal(result.clvRaw, -0.030334);
});

test('computeCLVOutcome returns missing_selection_side for moneyline pick without participant context', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // No participant seeded — event context will fail to resolve → missing_selection_side
  const outcome = await computeCLVOutcome(
    {
      id: 'pick-ml-no-ctx',
      submission_id: 'sub-ml-no-ctx',
      participant_id: null,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'moneyline',
      selection: 'Lakers',
      line: null,
      odds: -130,
      stake_units: 1,
      confidence: 0.6,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 80,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-21T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-21T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { date: '2026-04-21' },
      created_at: '2026-04-21T20:00:00.000Z',
      updated_at: '2026-04-21T20:05:00.000Z',
    },
    repositories,
  );

  assert.equal(outcome.result, null);
  // No participant → event context unresolvable → missing_event_context
  assert.equal(outcome.status, 'missing_event_context');
});

test('existing O/U CLV behavior is unchanged by moneyline path (regression)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_REG',
    displayName: 'Regression Player',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-reg',
    sportId: 'NBA',
    eventName: 'Regression Game',
    eventDate: '2026-04-22',
    status: 'scheduled',
    metadata: { starts_at: '2026-04-22T20:00:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-reg',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_REG',
      sportKey: 'NBA',
      line: 20.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-22T19:50:00.000Z',
      idempotencyKey: 'reg-offer',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-reg-ou',
      submission_id: 'sub-reg-ou',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'points-all-game-ou',
      selection: 'Over 20.5',
      line: 20.5,
      odds: -110,
      stake_units: 1,
      confidence: 0.6,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 80,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-22T18:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-22T18:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { eventName: 'Regression Game', date: '2026-04-22' },
      created_at: '2026-04-22T18:00:00.000Z',
      updated_at: '2026-04-22T18:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result, 'O/U pick should still compute CLV after moneyline path added');
  assert.equal(result.closingOdds, -110);
});

// ── UTV2-744: Multi-sport CLV fidelity ────────────────────────────────────

test('computeAndAttachCLV computes CLV for MLB player prop (hits-all-game-ou)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'MLB_PLAYER_1',
    displayName: 'MLB Player One',
    participantType: 'player',
    sport: 'MLB',
    league: 'MLB',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'mlb-evt-1',
    sportId: 'MLB',
    eventName: 'Cubs vs. Cardinals',
    eventDate: '2026-04-20',
    status: 'completed',
    metadata: { starts_at: '2026-04-20T17:10:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'mlb-evt-1',
      providerMarketKey: 'hits-all-game-ou',
      providerParticipantId: 'MLB_PLAYER_1',
      sportKey: 'MLB',
      line: 1.5,
      overOdds: -130,
      underOdds: 110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-20T17:00:00.000Z',
      idempotencyKey: 'mlb-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-mlb-1',
      submission_id: 'sub-mlb-1',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'hits-all-game-ou',
      selection: 'Over 1.5',
      line: 1.5,
      odds: -120,
      stake_units: 1,
      confidence: 0.65,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 82,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-20T14:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-20T14:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { eventName: 'Cubs vs. Cardinals', date: '2026-04-20' },
      created_at: '2026-04-20T14:00:00.000Z',
      updated_at: '2026-04-20T14:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result, 'MLB player prop must produce a CLV result');
  assert.equal(result.providerKey, 'sgo');
  // pick at -120 vs closing -130: pick is better odds → positive CLV
  assert.equal(result.closingOdds, -130);
  assert.equal(result.beatsClosingLine, true);
  assert.ok(result.clvRaw > 0);
});

test('computeAndAttachCLV computes CLV for NHL player prop (shots-all-game-ou)', async () => {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'NHL_PLAYER_1',
    displayName: 'NHL Player One',
    participantType: 'player',
    sport: 'NHL',
    league: 'NHL',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'nhl-evt-1',
    sportId: 'NHL',
    eventName: 'Oilers vs. Flames',
    eventDate: '2026-04-21',
    status: 'completed',
    metadata: { starts_at: '2026-04-21T19:00:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'nhl-evt-1',
      providerMarketKey: 'shots-all-game-ou',
      providerParticipantId: 'NHL_PLAYER_1',
      sportKey: 'NHL',
      line: 2.5,
      overOdds: -115,
      underOdds: -105,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-21T18:50:00.000Z',
      idempotencyKey: 'nhl-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-nhl-1',
      submission_id: 'sub-nhl-1',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'shots-all-game-ou',
      selection: 'Under 2.5',
      line: 2.5,
      odds: -110,
      stake_units: 1,
      confidence: 0.6,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 76,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-21T15:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-21T15:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { eventName: 'Oilers vs. Flames', date: '2026-04-21' },
      created_at: '2026-04-21T15:00:00.000Z',
      updated_at: '2026-04-21T15:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result, 'NHL player prop must produce a CLV result');
  assert.equal(result.providerKey, 'sgo');
  // Under pick at -110 (implied ~52.4%) vs closing fair under (~48.9% after devig from -115/-105)
  // pickImplied > closingFair → clvRaw > 0 → beatsClosingLine = true
  assert.equal(result.closingOdds, -105);
  // WORK-2026121563 rule 1: Under -110 (0.523810) closing at -105 (0.512195) did not beat the close.
  assert.equal(result.beatsClosingLine, false);
  assert.equal(result.clvRaw, -0.011614);
});

test('computeAndAttachCLV: pre-commence closing offer is used when available before game starts', async () => {
  // Validates that findClosingLine correctly selects an offer whose snapshot_at
  // is BEFORE the game start time — the canonical "closing line" in SGO.
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_PRECOMMENCE',
    displayName: 'Pre-Commence Player',
    participantType: 'player',
    sport: 'MLB',
    league: 'MLB',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-precommence',
    sportId: 'MLB',
    eventName: 'Red Sox vs. Yankees',
    eventDate: '2026-04-22',
    status: 'completed',
    metadata: { starts_at: '2026-04-22T19:05:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });

  // Snapshot at 18:55 — 10 min before game start (pre-commence, within cutoff window)
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-precommence',
      providerMarketKey: 'strikeouts-all-game-ou',
      providerParticipantId: 'PLAYER_PRECOMMENCE',
      sportKey: 'MLB',
      line: 5.5,
      overOdds: -140,
      underOdds: 120,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-22T18:55:00.000Z',
      idempotencyKey: 'precommence-offer-1',
      bookmakerKey: null,
    },
    // Post-game snapshot — should NOT be selected (after cutoff)
    {
      providerKey: 'sgo',
      providerEventId: 'evt-precommence',
      providerMarketKey: 'strikeouts-all-game-ou',
      providerParticipantId: 'PLAYER_PRECOMMENCE',
      sportKey: 'MLB',
      line: 5.5,
      overOdds: -160,
      underOdds: 140,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-04-22T22:30:00.000Z',
      idempotencyKey: 'postgame-offer-1',
      bookmakerKey: null,
    },
  ]);

  const result = await computeAndAttachCLV(
    {
      id: 'pick-precommence',
      submission_id: 'sub-precommence',
      participant_id: participant.id,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'strikeouts-all-game-ou',
      selection: 'Over 5.5',
      line: 5.5,
      odds: -130,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 84,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-22T16:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-22T16:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { eventName: 'Red Sox vs. Yankees', date: '2026-04-22' },
      created_at: '2026-04-22T16:00:00.000Z',
      updated_at: '2026-04-22T16:05:00.000Z',
    },
    repositories,
  );

  assert.ok(result, 'pre-commence closing line must produce a CLV result');
  // findClosingLine uses before: game_starts_at — must select the 18:55 snapshot, not the 22:30 one
  assert.equal(result.closingSnapshotAt, '2026-04-22T18:55:00.000Z');
  assert.equal(result.closingOdds, -140); // over side from 18:55 snapshot
});

test('computeCLVOutcome returns null when marketUniverseId references unknown row', async () => {
  const repositories = createInMemoryRepositoryBundle();
  // marketUniverse repo is empty — findByIds will return []

  const outcome = await computeCLVOutcome(
    {
      id: 'pick-unknown-universe',
      submission_id: 'sub-unknown-universe',
      participant_id: null,
      player_id: null,
      capper_id: null,
      market_type_id: null,
      sport_id: null,
      market: 'player_batting_hits_ou',
      selection: 'Over 1.5',
      line: 1.5,
      odds: -120,
      stake_units: 1,
      confidence: 0.7,
      source: 'api',
      approval_status: 'approved',
      promotion_status: 'qualified',
      promotion_target: 'best-bets',
      promotion_score: 84,
      promotion_reason: 'test',
      promotion_version: 'v1',
      promotion_decided_at: '2026-04-24T20:00:00.000Z',
      promotion_decided_by: 'api',
      status: 'posted',
      posted_at: '2026-04-24T20:05:00.000Z',
      settled_at: null,
      idempotency_key: null,
      metadata: { marketUniverseId: 'nonexistent-universe-id', date: '2026-04-24' },
      created_at: '2026-04-24T20:00:00.000Z',
      updated_at: '2026-04-24T20:05:00.000Z',
    },
    repositories,
  );

  assert.equal(outcome.result, null);
});

// ── INIT-4.3.1: Verified Closing-Source Hierarchy ────────────────────────────

const BASE_PICK = {
  id: 'pick-hierarchy-test',
  submission_id: 'sub-hierarchy-test',
  participant_id: null,
  player_id: null,
  capper_id: null,
  market_type_id: null,
  sport_id: 'NBA',
  market: 'player_batting_hits_ou',
  selection: 'Over 1.5',
  line: 1.5,
  odds: -120,
  stake_units: 1,
  confidence: 0.7,
  source: 'board-construction',
  approval_status: 'approved' as const,
  promotion_status: 'qualified' as const,
  promotion_target: 'best-bets',
  promotion_score: 91,
  promotion_reason: 'test',
  promotion_version: 'v1',
  promotion_decided_at: '2026-04-24T20:00:00.000Z',
  promotion_decided_by: 'api',
  status: 'posted' as const,
  posted_at: '2026-04-24T20:05:00.000Z',
  settled_at: null,
  idempotency_key: null,
  created_at: '2026-04-24T20:00:00.000Z',
  updated_at: '2026-04-24T20:05:00.000Z',
};

test('INIT-4.3.1: a pick linked to market_universe names the source that was used', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.marketUniverse.upsertMarketUniverse([
    {
      provider_key: 'sgo',
      provider_event_id: 'hierarchy-evt-1',
      provider_participant_id: 'PLAYER_H1',
      provider_market_key: 'hits-all-game-ou',
      sport_key: 'MLB',
      league_key: 'MLB',
      event_id: null,
      participant_id: null,
      market_type_id: 'player_batting_hits_ou',
      canonical_market_key: 'player_batting_hits_ou',
      current_line: 1.5,
      current_over_odds: -110,
      current_under_odds: -110,
      opening_line: 1.5,
      opening_over_odds: -110,
      opening_under_odds: -110,
      closing_line: 1.5,
      closing_over_odds: -140,
      closing_under_odds: 120,
      fair_over_prob: null,
      fair_under_prob: null,
      is_stale: false,
      last_offer_snapshot_at: '2026-04-24T22:00:00.000Z',
    },
  ]);
  await repositories.events.upsertByExternalId({
    externalId: 'hierarchy-evt-1', sportId: 'MLB', eventName: 'Linked Game hierarchy-evt-1', eventDate: '2026-04-24', status: 'scheduled', metadata: { starts_at: '2026-04-24T23:00:00.000Z' },
  });
  await repositories.providerOffers.upsertBatch([{
    providerKey: 'sgo', providerEventId: 'hierarchy-evt-1', providerMarketKey: 'hits-all-game-ou', providerParticipantId: 'PLAYER_H1',
    sportKey: 'MLB', line: 1.5, overOdds: -140, underOdds: 120, devigMode: 'PAIRED', isOpening: false, isClosing: false,
    snapshotAt: '2026-04-24T22:50:00.000Z', idempotencyKey: 'hierarchy-evt-1:current', bookmakerKey: 'pinnacle',
  }]);
  const [universe] = await repositories.marketUniverse.listForScan(1);
  assert.ok(universe);

  const outcome = await computeCLVOutcome(
    { ...BASE_PICK, metadata: { marketUniverseId: universe.id } },
    repositories,
  );

  assert.equal(outcome.status, 'computed');
  assert.ok(outcome.closingSourceVerification, 'closingSourceVerification must be set');
  assert.equal(outcome.closingSourceVerification!.sourceType, 'pinnacle_closing');
  assert.equal(outcome.closingSourceVerification!.rank, 2);
  assert.equal(outcome.closingSourceVerification!.isVerified, true);
  assert.equal(outcome.closingSourceVerification!.hierarchyVersion, CLOSING_SOURCE_HIERARCHY_VERSION);
  assert.ok(outcome.result?.closingSourceVerification, 'result.closingSourceVerification must be set');
  assert.equal(outcome.result!.closingSourceVerification.sourceType, 'pinnacle_closing');
});

test('INIT-4.3.1: pinnacle_closing resolves as rank 2, isVerified=true', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'hierarchy-evt-2',
      providerMarketKey: 'hits-all-game-ou',
      providerParticipantId: 'PLAYER_H2',
      sportKey: 'NBA',
      line: 1.5,
      overOdds: -145,
      underOdds: 125,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: true,
      snapshotAt: '2026-04-24T22:45:00.000Z',
      idempotencyKey: 'pinnacle-offer-h2',
      bookmakerKey: 'pinnacle',
    },
  ]);
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_H2',
    displayName: 'Hierarchy Player Two',
    participantType: 'player',
    sport: 'NBA',
    metadata: {},
  });

  const event = await repositories.events.upsertByExternalId({
    externalId: 'hierarchy-evt-2',
    eventName: 'Hierarchy Game 2',
    eventDate: '2026-04-24',
    sportId: 'NBA',
    status: 'scheduled',
    metadata: { starts_at: '2026-04-24T23:00:00Z' },
  });
  await repositories.eventParticipants.upsert({ eventId: event.id, participantId: participant.id, role: 'home' });

  const outcome = await computeCLVOutcome(
    {
      ...BASE_PICK,
      id: 'pick-pinnacle-h2',
      market: 'hits-all-game-ou',
      market_type_id: null,
      participant_id: participant.id,
      metadata: { date: '2026-04-24' },
    },
    repositories,
  );

  assert.equal(outcome.status, 'computed');
  assert.ok(outcome.closingSourceVerification);
  assert.equal(outcome.closingSourceVerification!.sourceType, 'pinnacle_closing');
  assert.equal(outcome.closingSourceVerification!.rank, 2);
  assert.equal(outcome.closingSourceVerification!.isVerified, true);
});

test('INIT-4.3.2: adversarial — inject missing close; quarantine is mandatory (no proxy fallback)', async () => {
  // Adversarial validation per INIT-4.3.2: inject a scenario with only opening-line data.
  // CLV MUST be quarantined (result=null, status=missing_closing_line).
  // The opening_line_proxy path has been removed — no proxy CLV may be produced.
  const repositories = createInMemoryRepositoryBundle();

  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_H3',
    displayName: 'Hierarchy Player Three',
    participantType: 'player',
    sport: 'NBA',
    metadata: {},
  });

  const event = await repositories.events.upsertByExternalId({
    externalId: 'hierarchy-evt-3',
    eventName: 'Hierarchy Game 3',
    eventDate: '2026-04-24',
    sportId: 'NBA',
    status: 'scheduled',
    metadata: { starts_at: '2026-04-24T23:00:00Z' },
  });
  await repositories.eventParticipants.upsert({ eventId: event.id, participantId: participant.id, role: 'home' });

  // Mock: no closing line, opening line exists — quarantine must fire
  repositories.providerOffers.findClosingLine = async () => null;
  repositories.providerOffers.findOpeningLine = async () => ({
    id: 'opening-offer-h3',
    provider_key: 'sgo',
    provider_event_id: 'hierarchy-evt-3',
    provider_market_key: 'hits-all-game-ou',
    provider_participant_id: 'PLAYER_H3',
    sport_key: 'NBA',
    line: 1.5,
    over_odds: -110,
    under_odds: -110,
    is_opening: true,
    is_closing: false,
    snapshot_at: '2026-04-24T18:00:00.000Z',
    idempotency_key: 'opening-offer-h3',
    bookmaker_key: null,
    devig_mode: 'PAIRED',
    created_at: '2026-04-24T18:00:00.000Z',
  } as unknown as import('@unit-talk/db').ProviderOfferRecord);

  const outcome = await computeCLVOutcome(
    {
      ...BASE_PICK,
      id: 'pick-adversarial-h3',
      market: 'hits-all-game-ou',
      market_type_id: null,
      participant_id: participant.id,
      metadata: { date: '2026-04-24' },
    },
    repositories,
  );

  // QUARANTINE INVARIANT: CLV must not be fabricated from an opening line
  assert.equal(outcome.result, null, 'CLV must be null — no verified closing source exists');
  assert.equal(outcome.status, 'missing_closing_line', 'status must be missing_closing_line (quarantine)');
  assert.equal(outcome.closingSourceVerification, undefined, 'no source verification when quarantined');
});

test('INIT-4.3.1: CLV result always carries closingSourceVerification when computed', async () => {
  const repositories = createInMemoryRepositoryBundle();
  await repositories.marketUniverse.upsertMarketUniverse([
    {
      provider_key: 'sgo',
      provider_event_id: 'hierarchy-evt-4',
      provider_participant_id: null,
      provider_market_key: 'total-game-ou',
      sport_key: 'NBA',
      league_key: 'NBA',
      event_id: null,
      participant_id: null,
      market_type_id: 'game_total_ou',
      canonical_market_key: 'game_total_ou',
      current_line: 220.5,
      current_over_odds: -110,
      current_under_odds: -110,
      opening_line: 220.5,
      opening_over_odds: -110,
      opening_under_odds: -110,
      closing_line: 220.5,
      closing_over_odds: -112,
      closing_under_odds: -108,
      fair_over_prob: null,
      fair_under_prob: null,
      is_stale: false,
      last_offer_snapshot_at: '2026-04-24T22:30:00.000Z',
    },
  ]);
  await repositories.events.upsertByExternalId({
    externalId: 'hierarchy-evt-4', sportId: 'MLB', eventName: 'Linked Game hierarchy-evt-4', eventDate: '2026-04-24', status: 'scheduled', metadata: { starts_at: '2026-04-24T23:00:00.000Z' },
  });
  await repositories.providerOffers.upsertBatch([{
    providerKey: 'sgo', providerEventId: 'hierarchy-evt-4', providerMarketKey: 'total-game-ou', providerParticipantId: null,
    sportKey: 'MLB', line: 220.5, overOdds: -112, underOdds: -108, devigMode: 'PAIRED', isOpening: false, isClosing: false,
    snapshotAt: '2026-04-24T22:50:00.000Z', idempotencyKey: 'hierarchy-evt-4:current', bookmakerKey: null,
  }]);
  const [universe] = await repositories.marketUniverse.listForScan(1);
  assert.ok(universe);

  const outcome = await computeCLVOutcome(
    {
      ...BASE_PICK,
      id: 'pick-always-csv',
      market: 'game_total_ou',
      selection: 'Over 220.5',
      line: 220.5,
      metadata: { marketUniverseId: universe.id },
    },
    repositories,
  );

  assert.equal(outcome.status, 'computed');
  assert.ok(outcome.result);
  assert.ok(outcome.result.closingSourceVerification, 'every computed CLVResult must have closingSourceVerification');
  assert.equal(typeof outcome.result.closingSourceVerification.rank, 'number');
  assert.equal(typeof outcome.result.closingSourceVerification.isVerified, 'boolean');
  assert.equal(outcome.result.closingSourceVerification.hierarchyVersion, CLOSING_SOURCE_HIERARCHY_VERSION);
});

// ── INIT-4.3.3: Fallback Audit Events ────────────────────────────────────────

test('INIT-4.3.3: isCLVFallbackSource returns false for rank 1 and 2 (primary sources)', () => {
  const rank1: import('./clv-service.js').ClosingSourceVerification = {
    sourceType: 'market_universe_provenance', rank: 1, isVerified: true, hierarchyVersion: '1', providerKey: 'sgo',
  };
  const rank2: import('./clv-service.js').ClosingSourceVerification = {
    sourceType: 'pinnacle_closing', rank: 2, isVerified: true, hierarchyVersion: '1', providerKey: 'pinnacle',
  };
  assert.equal(isCLVFallbackSource(rank1), false, 'rank 1 is primary — not a fallback');
  assert.equal(isCLVFallbackSource(rank2), false, 'rank 2 is primary — not a fallback');
});

test('INIT-4.3.3: isCLVFallbackSource returns true for rank 3 and 4 (secondary fallback sources)', () => {
  const rank3: import('./clv-service.js').ClosingSourceVerification = {
    sourceType: 'consensus_closing', rank: 3, isVerified: true, hierarchyVersion: '1', providerKey: 'sgo',
  };
  const rank4: import('./clv-service.js').ClosingSourceVerification = {
    sourceType: 'market_universe_fallback', rank: 4, isVerified: true, hierarchyVersion: '1', providerKey: 'sgo',
  };
  assert.equal(isCLVFallbackSource(rank3), true, 'rank 3 is a fallback');
  assert.equal(isCLVFallbackSource(rank4), true, 'rank 4 is a fallback');
});

// ── WORK-2026110802: a manual coverage-gap player never receives CLV ────────────
// The fixture is deliberately the worst case: the typed name equals a canonical participant
// with an event link and a priced offer, so the metadata.player name fallback WOULD compute
// CLV. A manual player is unverified by definition, and the mission forbids a CLV claim on it.

async function seedNameMatchedPlayerProp() {
  const repositories = createInMemoryRepositoryBundle();
  const participant = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_TATUM',
    displayName: 'Jayson Tatum',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-tatum',
    sportId: 'NBA',
    eventName: 'Boston Celtics @ Milwaukee Bucks',
    eventDate: '2026-11-08',
    status: 'scheduled',
    metadata: { starts_at: '2026-11-08T23:30:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: participant.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch([
    {
      providerKey: 'sgo',
      providerEventId: 'evt-tatum',
      providerMarketKey: 'points-all-game-ou',
      providerParticipantId: 'PLAYER_TATUM',
      sportKey: 'NBA',
      line: 27.5,
      overOdds: -110,
      underOdds: -110,
      devigMode: 'PAIRED',
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-11-08T23:00:00.000Z',
      idempotencyKey: 'tatum-offer-1',
      bookmakerKey: null,
    },
  ]);
  return repositories;
}

function nameMatchedPick(metadata: Record<string, unknown>): PickRecord {
  return makeGameTotalPick({
    id: 'pick-manual-player',
    submission_id: 'submission-manual-player',
    market_type_id: null,
    sport_id: null,
    market: 'points-all-game-ou',
    selection: 'Jayson Tatum O 27.5',
    line: 27.5,
    odds: -105,
    source: 'smart-form',
    metadata: { player: 'Jayson Tatum', sport: 'NBA', eventName: 'Boston Celtics @ Milwaukee Bucks', date: '2026-11-08', ...metadata },
  });
}

const manualPlayerResolution = {
  resolution: 'canonical',
  sportId: 'NBA',
  eventId: null,
  player: null,
  manualPlayer: { displayName: 'Jayson Tatum', canonicalParticipantId: null, reason: 'unverified-identity' },
};

// WORK-2026110802 PM ruling: stored rows written before the rewording keep the legacy stamp
// and reason, and must be excluded exactly like new ones.
const legacyManualPlayerResolution = {
  ...manualPlayerResolution,
  manualPlayer: { ...manualPlayerResolution.manualPlayer, reason: 'canonical-coverage-gap' },
};

test('WORK-2026110802: control -- the same name-matched pick without manual provenance computes CLV', async () => {
  const repositories = await seedNameMatchedPlayerProp();
  const outcome = await computeCLVOutcome(nameMatchedPick({}), repositories);
  assert.equal(outcome.status, 'computed');
  assert.ok(outcome.result, 'non-vacuity: the fixture must be one the name fallback prices');
});

for (const [label, metadata] of [
  ['server-stamped playerProvenance', { playerProvenance: 'manual-unverified-identity' }],
  ['legacy server-stamped playerProvenance', { playerProvenance: 'manual-coverage-gap' }],
  ['participantResolution.manualPlayer only', { participantResolution: manualPlayerResolution }],
  ['legacy participantResolution.manualPlayer only', { participantResolution: legacyManualPlayerResolution }],
  ['both markers', { playerProvenance: 'manual-unverified-identity', participantResolution: manualPlayerResolution }],
  ['both legacy markers', { playerProvenance: 'manual-coverage-gap', participantResolution: legacyManualPlayerResolution }],
] as const) {
  test(`WORK-2026110802: a manual, unverified player gets no CLV through the name fallback (${label})`, async () => {
    const repositories = await seedNameMatchedPlayerProp();
    assert.equal(isManualPlayerUnverifiedIdentityPick(nameMatchedPick(metadata)), true);
    const outcome = await computeCLVOutcome(nameMatchedPick(metadata), repositories);
    assert.equal(outcome.result, null);
    assert.equal(outcome.status, 'manual_player_unverified_identity');
    assert.equal(outcome.resolvedClosingLine, undefined);

    const warnings: unknown[] = [];
    const attached = await computeAndAttachCLV(nameMatchedPick(metadata), repositories, {
      logger: { warn: (...args: unknown[]) => warnings.push(args) },
    });
    assert.equal(attached, null);
    assert.equal(warnings.length, 1, 'the skip is logged with its explicit reason');
  });
}

test('WORK-2026110802: a manual, unverified player gets no CLV even with a caller pre-resolved context', async () => {
  // settlement-service builds preResolvedContext with its own metadata.player name match;
  // the exclusion must hold on that path too.
  const repositories = await seedNameMatchedPlayerProp();
  const preResolvedContext = {
    providerEventId: 'evt-tatum',
    eventStartTime: '2026-11-08T23:30:00.000Z',
    participantExternalId: 'PLAYER_TATUM',
  };
  const control = await computeCLVOutcome(nameMatchedPick({}), repositories, { preResolvedContext });
  assert.equal(control.status, 'computed', 'non-vacuity: the pre-resolved context prices the control pick');

  for (const playerProvenance of ['manual-unverified-identity', 'manual-coverage-gap']) {
    const outcome = await computeCLVOutcome(nameMatchedPick({ playerProvenance }), repositories, {
      preResolvedContext,
    });
    assert.equal(outcome.result, null, playerProvenance);
    assert.equal(outcome.status, 'manual_player_unverified_identity', playerProvenance);
  }
});

test('WORK-2026110802: an unrelated playerProvenance value does not suppress CLV', async () => {
  const repositories = await seedNameMatchedPlayerProp();
  const outcome = await computeCLVOutcome(
    nameMatchedPick({ playerProvenance: 'something-else', participantResolution: { resolution: 'canonical', manualPlayer: null } }),
    repositories,
  );
  assert.equal(outcome.status, 'computed');
});

test('WORK-2026110802 P3: the participant name fallback itself never resolves a manual, unverified player', async () => {
  // computeCLVOutcome's early exclusion shadows this guard, so it is pinned directly: any
  // other caller of the resolver must not launder a manual player into a canonical id.
  const repositories = await seedNameMatchedPlayerProp();
  const control = await resolveParticipantId(nameMatchedPick({}), repositories.participants);
  assert.ok(control, 'non-vacuity: the name fallback resolves the unmarked control pick');

  for (const metadata of [
    { playerProvenance: 'manual-unverified-identity' },
    { playerProvenance: 'manual-coverage-gap' },
    { participantResolution: manualPlayerResolution },
    { participantResolution: legacyManualPlayerResolution },
  ]) {
    assert.equal(await resolveParticipantId(nameMatchedPick(metadata), repositories.participants), null);
  }
});

test('an opening price sent with the last poll is never graded as the closing price', async () => {
  const start = '2026-06-20T23:30:00.000Z';
  const grade = async (prices: Array<{ book: string | null; over: number; type?: 'open'; provider?: string }>) => {
    const repositories = createInMemoryRepositoryBundle();
    repositories.providerOffers.resolveProviderMarketKey = async () => 'points-all-game-ou';
    for (const { book, over, type, provider = 'sgo' } of prices) {
      await repositories.providerOffers.upsertBatch([{
        providerKey: provider, providerEventId: 'evt', providerMarketKey: 'points-all-game-ou', providerParticipantId: null,
        sportKey: 'NBA', line: 220.5, overOdds: over, underOdds: -110, devigMode: 'PAIRED', isOpening: type === 'open', isClosing: false,
        snapshotAt: '2026-06-20T23:25:00.000Z', bookmakerKey: book,
        idempotencyKey: [provider, 'evt', 'points', book ?? 'consensus', ...(type ? [type] : [])].join(':'),
      }]);
    }
    await repositories.providerOffers.markClosingLines([{ providerEventId: 'evt', commenceTime: start }], start, { includeBookmakerKey: true });
    const outcome = await computeCLVOutcome(makeGameTotalPick(), repositories, {
      preResolvedContext: { providerEventId: 'evt', eventStartTime: start, participantExternalId: null },
    });
    return [outcome.status, outcome.result?.closingOdds ?? null, outcome.closingSourceVerification?.sourceType ?? null];
  };
  const opening = { over: 200, type: 'open' as const };

  for (const order of [[0, 1], [1, 0]]) {
    const prices = [{ book: 'pinnacle', ...opening }, { book: 'pinnacle', over: -120 }];
    assert.deepEqual(await grade(order.map((index) => prices[index]!)), ['computed', -120, 'pinnacle_closing']);
  }
  // Pinnacle has only an opening price: the fallback book's live price is used.
  assert.deepEqual(
    await grade([{ book: 'pinnacle', ...opening }, { book: 'fanduel', ...opening }, { book: 'fanduel', over: -130 }]),
    ['computed', -130, 'consensus_closing'],
  );
  // Only opening prices anywhere: unavailable, with no result.
  assert.deepEqual(await grade([{ book: 'pinnacle', ...opening }, { book: 'fanduel', ...opening }]), ['missing_closing_line', null, null]);
  // WORK-2026122511: another feed's row is never the close, and never hides SGO's live price.
  const foreign = { book: 'pinnacle', ...opening, provider: 'odds-api' };
  assert.deepEqual(await grade([foreign]), ['missing_closing_line', null, null]);
  assert.deepEqual(await grade([foreign, { book: 'pinnacle', over: -120 }]), ['computed', -120, 'pinnacle_closing']);
});

/** Grades one pick against one closing price, through the stored market line and through the offer lookup. */
test("WORK-2026121581: the event reads for one closing price stay the same as the player's older games grow", async (t) => {
  const readsWith = async (olderGames: number) => {
    const repositories = await seedNameMatchedPlayerProp();
    const player = await repositories.participants.findByExternalId('PLAYER_TATUM');
    assert.ok(player);
    for (let index = 0; index < olderGames; index++) {
      const older = await repositories.events.upsertByExternalId({
        externalId: `older-${index}`,
        sportId: 'NBA',
        eventName: `Older game ${index}`,
        eventDate: '2025-01-01',
        status: 'completed',
        metadata: {},
      });
      await repositories.eventParticipants.upsert({
        eventId: older.id,
        participantId: player.id,
        role: 'competitor',
      });
    }
    const one = t.mock.method(InMemoryEventRepository.prototype, 'findById');
    const many = t.mock.method(InMemoryEventRepository.prototype, 'listByIds');
    const outcome = await computeCLVOutcome(nameMatchedPick({}), repositories);
    const counts = { one: one.mock.callCount(), many: many.mock.callCount() };
    one.mock.restore();
    many.mock.restore();
    assert.equal(outcome.status, 'computed');
    return counts;
  };
  const few = await readsWith(2);
  assert.ok(few.many >= 1);
  assert.deepEqual(await readsWith(150), few);
});

test('WORK-2026121581: past 1,000 older games, the closing price still comes from the game of the pick', async () => {
  const repositories = createInMemoryRepositoryBundle();
  repositories.eventParticipants = cappedEventLinks();
  const player = await repositories.participants.upsertByExternalId({
    externalId: 'PLAYER_TATUM',
    displayName: 'Jayson Tatum',
    participantType: 'player',
    sport: 'NBA',
    league: 'NBA',
    metadata: {},
  });
  for (let index = 0; index <= 1000; index++) {
    const startsAt = index === 1000 ? '2026-11-08T23:30:00.000Z' : '2026-11-06T23:30:00.000Z';
    const event = await repositories.events.upsertByExternalId({
      externalId: `evt-${index}`,
      sportId: 'NBA',
      eventName: `Game ${index}`,
      eventDate: startsAt.slice(0, 10),
      status: 'scheduled',
      metadata: { starts_at: startsAt },
    });
    await repositories.eventParticipants.upsert({
      eventId: event.id,
      participantId: player.id,
      role: 'competitor',
    });
  }
  const closing = (event: string, snapshotAt: string) => ({
    providerKey: 'sgo',
    providerEventId: event,
    providerMarketKey: 'points-all-game-ou',
    providerParticipantId: 'PLAYER_TATUM',
    sportKey: 'NBA',
    line: 27.5,
    overOdds: -110,
    underOdds: -110,
    devigMode: 'PAIRED' as const,
    isOpening: false,
    isClosing: false,
    snapshotAt,
    idempotencyKey: event,
    bookmakerKey: null,
  });
  await repositories.providerOffers.upsertBatch([
    closing('evt-0', '2026-11-06T23:00:00.000Z'),
    closing('evt-1000', '2026-11-08T23:00:00.000Z'),
  ]);

  const outcome = await computeCLVOutcome(
    { ...nameMatchedPick({ eventName: 'Game 1000' }), created_at: '2026-11-08T20:00:00.000Z' },
    repositories,
  );
  assert.equal(outcome.resolvedClosingLine?.provider_event_id, 'evt-1000');
});

async function gradeBothWays(pickOdds: number, side: 'Over' | 'Under', over: unknown, under: unknown) {
  const start = '2026-06-20T23:30:00.000Z';
  const price = async () => ({
    line: 8.5, over_odds: over, under_odds: under, snapshot_at: start, provider_key: 'sgo',
  } as never);
  const direct = createInMemoryRepositoryBundle();
  direct.providerOffers.findClosingLine = price;
  direct.marketUniverse.findByIds = async () => [{
    closing_line: 8.5, closing_over_odds: over, closing_under_odds: under, last_offer_snapshot_at: start, provider_key: 'sgo',
    provider_market_key: 'points-all-game-ou', provider_event_id: 'evt', provider_participant_id: null,
  } as never];
  const lookup = createInMemoryRepositoryBundle();
  lookup.providerOffers.findClosingLine = price;
  const pick = { odds: pickOdds, selection: `${side} 8.5`, line: 8.5 };
  const context = { preResolvedContext: { providerEventId: 'evt', eventStartTime: start, participantExternalId: null } };
  return [
    await computeCLVOutcome(makeGameTotalPick({ ...pick, metadata: { marketUniverseId: 'mu', eventStartTime: start } }), direct),
    await computeCLVOutcome(makeGameTotalPick(pick), lookup, context),
  ];
}

const MISSING_PRICES = [null, undefined, 0, 50, -99, Number.NaN, Number.POSITIVE_INFINITY];

test('WORK-2026121563 rule 2: a one-sided closing price uses the same sum, and the close says it had one side', async () => {
  for (const missing of MISSING_PRICES) {
    for (const [side, over, under] of [['Over', -120, missing], ['Under', missing, -120]] as const) {
      for (const outcome of await gradeBothWays(-120, side, over, under)) {
        assert.equal(outcome.status, 'computed');
        assert.equal(outcome.result?.clvRaw, 0, `${side}, missing side ${String(missing)}`);
        assert.equal(outcome.result?.clvPercent, 0);
        assert.equal(outcome.result?.beatsClosingLine, false);
        assert.equal(outcome.result !== null && 'isSingleSideDevig' in outcome.result, false);
        assert.equal(outcome.result?.clvVersion, 2);
        assert.equal(outcome.resolvedClosingLine?.devig_mode, 'FALLBACK_SINGLE_SIDED');
      }
      // WORK-2026121563 rule 1: closing implied minus pick implied, -120 close against a -110 pick: 0.545455 - 0.523810.
      for (const outcome of await gradeBothWays(-110, side, over, under)) assert.equal(outcome.result?.clvRaw, 0.021645);
    }
  }
});

test('a closing line with no real price on the side of the pick gives no CLV', async () => {
  for (const missing of MISSING_PRICES) {
    for (const [side, over, under] of [['Over', missing, -120], ['Under', -120, missing]] as const) {
      for (const outcome of await gradeBothWays(-120, side, over, under)) {
        assert.equal(outcome.status, 'missing_priced_side');
        assert.equal(outcome.result, null);
        assert.equal(outcome.resolvedClosingLine, undefined);
      }
    }
  }
});

test('WORK-2026121563 rules 1-3: a two-sided closing price keeps its margin, like the pick', async () => {
  // Re-derived from Draft 3: closing implied minus pick implied, both straight from the American prices.
  for (const [pickOdds, side, over, under, expected] of [
    [-120, 'Over', -120, 100, 0], [-120, 'Under', -120, 100, -0.045455], [-110, 'Over', -110, -110, 0], [150, 'Over', -100, 100, 0.1],
  ] as const) {
    for (const outcome of await gradeBothWays(pickOdds, side, over, under)) {
      assert.equal(outcome.result?.clvRaw, expected);
      assert.equal(outcome.result && 'isSingleSideDevig' in outcome.result, false);
      assert.equal(outcome.resolvedClosingLine?.devig_mode, 'PAIRED');
    }
  }
});

/** The closing price found for a Track Only prop, from the market name the Smart Form sends. */
async function closingOddsForFormProp(input: {
  sport: string;
  market: string;
  statType: string;
  /** SGO market name to closing Over price. */
  prices: Record<string, number>;
  /** Rows of provider_market_aliases: saved id to SGO market name. */
  aliases?: Record<string, string>;
}) {
  const repositories = createInMemoryRepositoryBundle();
  repositories.providerOffers.resolveProviderMarketKey = async (key) => input.aliases?.[key] ?? null;
  const eventName = 'Visitors vs. Hosts';
  const player = await repositories.participants.upsertByExternalId({
    externalId: 'INVENTED_PLAYER',
    displayName: 'Invented Player',
    participantType: 'player',
    sport: input.sport,
    league: input.sport,
    metadata: {},
  });
  const event = await repositories.events.upsertByExternalId({
    externalId: 'INVENTED_GAME',
    sportId: input.sport,
    eventName,
    eventDate: '2026-12-20',
    status: 'completed',
    metadata: { starts_at: '2026-12-20T18:00:00.000Z' },
  });
  await repositories.eventParticipants.upsert({
    eventId: event.id,
    participantId: player.id,
    role: 'competitor',
  });
  await repositories.providerOffers.upsertBatch(
    Object.entries(input.prices).map(([providerMarketKey, overOdds]) => ({
      providerKey: 'sgo',
      providerEventId: 'INVENTED_GAME',
      providerMarketKey,
      providerParticipantId: 'INVENTED_PLAYER',
      sportKey: input.sport,
      line: 1.5,
      overOdds,
      underOdds: -110,
      devigMode: 'PAIRED' as const,
      isOpening: false,
      isClosing: false,
      snapshotAt: '2026-12-20T17:50:00.000Z',
      idempotencyKey: `invented-${providerMarketKey}`,
      bookmakerKey: null,
    })),
  );
  const { pickRecord } = await processSubmission(
    {
      source: 'api',
      market: input.market,
      selection: 'Over 1.5',
      line: 1.5,
      odds: -105,
      stakeUnits: 1,
      eventName,
      metadata: {
        distributionMode: 'track-only',
        sport: input.sport,
        date: '2026-12-20',
        eventName,
        marketType: 'player-prop',
        statType: input.statType,
        playerId: player.id,
      },
    },
    repositories,
  );
  return (await computeAndAttachCLV(pickRecord, repositories))?.closingOdds ?? null;
}

test('NFL and NHL form props find the closing price of their own market', async () => {
  for (const [sport, market, statType, sgoKey] of [
    ['NFL', 'player.passing_yards', 'Passing Yards', 'passing_yards-all-game-ou'],
    ['NFL', 'player.passing_touchdowns', 'Passing Touchdowns', 'passing_touchdowns-all-game-ou'],
    ['NFL', 'player.passing_attempts', 'Passing Attempts', 'passing_attempts-all-game-ou'],
    ['NFL', 'player.rushing_yards', 'Rushing Yards', 'rushing_yards-all-game-ou'],
    ['NFL', 'player.rushing_attempts', 'Rushing Attempts', 'rushing_attempts-all-game-ou'],
    ['NFL', 'player.receiving_yards', 'Receiving Yards', 'receiving_yards-all-game-ou'],
    ['NFL', 'player.receptions', 'Receptions', 'receiving_receptions-all-game-ou'],
    ['NHL', 'player.shots', 'Shots on Goal', 'shots_onGoal-all-game-ou'],
    ['NHL', 'player.saves', 'Saves', 'goalie_saves-all-game-ou'],
    ['NHL', 'player.blocked_shots', 'Blocked Shots', 'blocks-all-game-ou'],
  ] as const) {
    const prices = { 'points-all-game-ou': -250, [sgoKey]: -135 };
    assert.equal(await closingOddsForFormProp({ sport, market, statType, prices }), -135, market);
  }
});

for (const [sport, market, aliasAnswer, sgoKey] of [
  // [sport, saved market, the alias table's answer in production, SGO's name on prices]
  ['NBA', 'player_fgm_ou', 'fieldGoals-all-game-ou', 'fieldGoalsMade-all-game-ou'],
  ['NBA', 'player_ftm_ou', 'freeThrows-all-game-ou', 'freeThrowsMade-all-game-ou'],
  ['NBA', 'player_minutes_ou', 'minutes-all-game-ou', 'minutesPlayed-all-game-ou'],
  ['NBA', 'player_plus_minus_ou', 'plus_minus-all-game-ou', 'plusMinus-all-game-ou'],
  ['NHL', 'player_goals_against_ou', 'goalie_goals_against-all-game-ou', 'goalie_goalsAgainst-all-game-ou'],
  ['NBA', 'player_fga_ou', 'fieldGoalsAttempted-all-game-ou', 'fieldGoalsAttempted-all-game-ou'],
  ['NBA', 'player_fta_ou', 'freeThrowsAttempted-all-game-ou', 'freeThrowsAttempted-all-game-ou'],
  ['NBA', 'player_2pm_ou', 'twoPointersMade-all-game-ou', 'twoPointersMade-all-game-ou'],
  ['NBA', 'player_2pa_ou', 'twoPointersAttempted-all-game-ou', 'twoPointersAttempted-all-game-ou'],
  ['NBA', 'player_3pa_ou', 'threePointersAttempted-all-game-ou', 'threePointersAttempted-all-game-ou'],
  ['NBA', 'player_blocks_steals_ou', 'blocks+steals-all-game-ou', 'blocks+steals-all-game-ou'],
  ['NBA', 'player_3pm_ou', 'threePointersMade-all-game-ou', 'threePointersMade-all-game-ou'],
  ['NBA', 'player_pts_asts_ou', 'points+assists-all-game-ou', 'points+assists-all-game-ou'],
  ['NBA', 'player_fantasy_score_ou', 'fantasyScore-all-game-ou', 'fantasyScore-all-game-ou'],
] as const) {
  test(`WORK-2026122617: ${sport} ${market} is compared with SGO's price for that stat`, async () => {
    const closing = (prices: Record<string, number>) =>
      closingOddsForFormProp({ sport, market, statType: 'Any', prices, aliases: { [market]: aliasAnswer } });
    assert.equal(await closing({ 'points-all-game-ou': -250, [sgoKey]: -135 }), -135);
    assert.equal(await closing({ 'points-all-game-ou': -250 }), null);
  });
}

const NHL_ALIASES = {
  player_hockey_points_ou: 'goals+assists-all-game-ou',
  player_goals_ou: 'points-all-game-ou',
  player_points_ou: 'points-all-game-ou',
};

test('NHL Points is compared with the goals + assists price, never the goals price', async () => {
  const closing = (prices: Record<string, number>) =>
    closingOddsForFormProp({
      sport: 'NHL',
      market: 'player_hockey_points_ou',
      statType: 'Points',
      prices,
      aliases: NHL_ALIASES,
    });
  assert.equal(await closing({ 'points-all-game-ou': 180, 'goals+assists-all-game-ou': -135 }), -135);
  assert.equal(await closing({ 'points-all-game-ou': 180 }), null, 'no price is better than the wrong one');
});

test('NHL Goals is compared with the goals price', async () => {
  assert.equal(
    await closingOddsForFormProp({
      sport: 'NHL',
      market: 'player.goals',
      statType: 'Goals',
      prices: { 'points-all-game-ou': 180, 'goals+assists-all-game-ou': -135 },
      aliases: NHL_ALIASES,
    }),
    180,
  );
});

// ── WORK-2026121554: only a fresh price counts as the closing price ──────────

const TIP = '2026-06-20T23:30:00.000Z';
const before = (minutes: number, start = TIP) => new Date(Date.parse(start) - minutes * 60_000).toISOString();

async function totalWith(
  prices: Array<{ at: string; line: number; book?: string | null; key?: string }>,
  start: string | null = TIP,
) {
  const repositories = createInMemoryRepositoryBundle();
  const event = await repositories.events.upsertByExternalId({
    externalId: 'evt-fresh', sportId: 'NBA', eventName: 'Away vs. Home', eventDate: '2026-06-20', status: 'scheduled',
    metadata: start === null ? {} : { starts_at: start },
  });
  await repositories.providerOffers.upsertBatch(prices.map(({ at, line, book = null, key = 'current' }, index) => ({
    providerKey: 'sgo', providerEventId: 'evt-fresh', providerMarketKey: 'game_total_ou', providerParticipantId: null, sportKey: 'NBA',
    line, overOdds: -110, underOdds: -110, devigMode: 'PAIRED' as const, isOpening: false, isClosing: key === 'close',
    snapshotAt: at, idempotencyKey: `evt-fresh:${index}:${key}`, bookmakerKey: book,
  })));
  const grade = (metadata: Record<string, unknown> = {}) =>
    computeCLVOutcome(makeGameTotalPick({ selection: 'Over 220', line: 220, metadata: { eventId: event.id, ...metadata } }), repositories);
  return { repositories, event, grade };
}

test('WORK-2026121554 AC3: 30 minutes is the limit, and a price after the start never counts', async () => {
  for (const [minutes, status] of [
    [0, 'computed'], [23, 'computed'], [29, 'computed'], [30, 'computed'],
    [30 + 1 / 60, 'stale_closing_line'], [31, 'stale_closing_line'], [34.5, 'stale_closing_line'], [-1, 'missing_closing_line'],
  ] as const) {
    const { grade } = await totalWith([{ at: before(minutes), line: 220 }]);
    assert.equal((await grade()).status, status, `${minutes} minutes before the start`);
  }
});

test('WORK-2026121554 AC1: an old price gives no CLV, and says how old it was', async () => {
  const { grade } = await totalWith([{ at: before(360), line: 220 }]);
  const outcome = await grade();
  assert.equal(outcome.status, 'stale_closing_line');
  assert.equal(outcome.result, null);
  assert.equal(outcome.resolvedClosingLine, undefined);
  assert.deepEqual(outcome.close, {
    trusted: false, source: 'consensus_closing', snapshotAt: before(360), startsAt: TIP, ageMs: 360 * 60_000,
  });
});

test('WORK-2026121554 AC8: an old Pinnacle price does not block a fresh one, and the label names the source', async () => {
  const old = { at: before(90), line: 210, book: 'pinnacle' };
  const stale = await (await totalWith([old, { at: before(3), line: 220 }])).grade();
  assert.deepEqual([stale.resolvedClosingLine?.line, stale.close?.source, stale.resolvedClosingLine?.bookmaker_key], [220, 'consensus_closing', null]);
  const fresh = await (await totalWith([{ ...old, at: before(8) }, { at: before(3), line: 220 }])).grade();
  assert.deepEqual([fresh.resolvedClosingLine?.line, fresh.close?.source, fresh.resolvedClosingLine?.bookmaker_key], [210, 'pinnacle_closing', 'pinnacle']);
});

test("WORK-2026121554 AC8: SGO's own closing price is never a price we saw", async () => {
  const provider = { at: before(1), line: 199, key: 'close' };
  assert.equal((await (await totalWith([provider])).grade()).status, 'missing_closing_line');
  assert.equal((await (await totalWith([provider, { at: before(6), line: 220 }])).grade()).resolvedClosingLine?.line, 220);
  assert.equal((await (await totalWith([provider, { at: before(60), line: 220 }])).grade()).status, 'stale_closing_line');
});

test('WORK-2026121554 AC7: the start on the game wins over the one saved with the pick', async () => {
  const prices = [{ at: before(5), line: 220 }, { at: before(-40), line: 230 }];
  const later = await totalWith(prices, before(-45));
  assert.equal((await later.grade({ eventStartTime: TIP })).resolvedClosingLine?.line, 230, 'moved later');
  const earlier = await totalWith([{ at: before(35), line: 220 }, { at: before(5), line: 230 }], before(30));
  assert.equal((await earlier.grade({ eventStartTime: TIP })).resolvedClosingLine?.line, 220, 'moved earlier: 23:25 is during the game');
});

test('WORK-2026121554 AC7: without a start there is no trusted close, and a date alone is not a start', async () => {
  for (const start of [null, '2026-06-20', 'soon']) {
    const { grade } = await totalWith([{ at: before(5), line: 220 }], start);
    assert.equal((await grade({ date: '2026-06-20' })).status, 'missing_closing_line', String(start));
    assert.equal((await grade({ eventStartTime: TIP })).resolvedClosingLine?.line, 220, 'the saved start is used only then');
  }
});

test('WORK-2026121554 AC6: a pick linked to market_universe gets the same CLV as one that is not', async () => {
  for (const minutes of [5, 45]) {
    const { repositories, grade } = await totalWith([{ at: before(minutes), line: 220 }]);
    repositories.marketUniverse.findByIds = async () => [{
      provider_key: 'sgo', provider_event_id: 'evt-fresh', provider_market_key: 'game_total_ou', provider_participant_id: null,
      closing_line: 250, closing_over_odds: -500, closing_under_odds: 350, last_offer_snapshot_at: TIP,
    } as never];
    const [plain, linked] = [await grade(), await grade({ marketUniverseId: 'mu' })];
    assert.deepEqual([linked.status, linked.result, linked.close], [plain.status, plain.result, plain.close]);
  }
});

test('WORK-2026121554 rule 1: the shared choice refuses a price from after the start, or with no time', () => {
  assert.deepEqual([0, 30, 30.1, -0.1].map((minutes) => isTrustedCloseTime(before(minutes), TIP)), [true, true, false, false]);
  assert.deepEqual([isTrustedCloseTime(null, TIP), isTrustedCloseTime('', TIP)], [false, false]);
  const offer = (name: string, minutes: number, book: string | null = null) => ({
    provider_key: 'sgo', idempotency_key: name, snapshot_at: before(minutes), bookmaker_key: book, over_odds: -110, under_odds: -110,
  });
  const pick = (...offers: Array<ReturnType<typeof offer>>) => chooseTrustedClose(offers, TIP)?.idempotency_key ?? null;
  assert.equal(pick(offer('during', -2), offer('last', 4), offer('earlier', 9)), 'last');
  assert.equal(pick(offer('pin', 9, 'pinnacle'), offer('last', 4)), 'pin');
  assert.equal(pick(offer('pin', 40, 'pinnacle'), offer('last', 4)), 'last');
  assert.equal(pick(offer('x:open', 1), offer('x:close', 1), offer('during', -2), offer('old', 31)), null);
});

// ── WORK-2026121563: CLV sign, line rule and calculation version ─────────────

/** The pick's chance from its American price, margin left in. Written out here so the tests do not reuse the code under test. */
const impliedChance = (price: number) => (price < 0 ? -price / (-price + 100) : 100 / (price + 100));
const sixPlaces = (value: number) => Math.round(value * 1e6) / 1e6;

/** Grades one pick on both paths (market_universe link and event lookup) against one close. */
async function gradeAgainstClose(
  pick: { odds: number; side: 'Over' | 'Under'; line: number | null },
  close: { line: unknown; over: unknown; under: unknown },
) {
  const start = '2026-06-20T23:30:00.000Z';
  const price = async () => ({
    line: close.line, over_odds: close.over, under_odds: close.under, snapshot_at: start, provider_key: 'sgo',
  } as never);
  const direct = createInMemoryRepositoryBundle();
  direct.providerOffers.findClosingLine = price;
  direct.marketUniverse.findByIds = async () => [{
    closing_line: close.line, closing_over_odds: close.over, closing_under_odds: close.under, last_offer_snapshot_at: start,
    provider_key: 'sgo', provider_market_key: 'points-all-game-ou', provider_event_id: 'evt', provider_participant_id: null,
  } as never];
  const lookup = createInMemoryRepositoryBundle();
  lookup.providerOffers.findClosingLine = price;
  const fields = { odds: pick.odds, selection: `${pick.side} ${pick.line ?? ''}`.trim(), line: pick.line };
  const context = { preResolvedContext: { providerEventId: 'evt', eventStartTime: start, participantExternalId: null } };
  return [
    await computeCLVOutcome(makeGameTotalPick({ ...fields, metadata: { marketUniverseId: 'mu', eventStartTime: start } }), direct),
    await computeCLVOutcome(makeGameTotalPick(fields), lookup, context),
  ];
}

const PRICE_GRID = [-400, -300, -200, -150, -120, -110, -105, -100, 100, 105, 110, 120, 150, 200, 300, 400];

test('WORK-2026121563 AC1/AC4: across -400..+400, CLV is the closing chance minus the pick chance, on both paths', async () => {
  for (const pickOdds of PRICE_GRID) {
    for (const closing of PRICE_GRID) {
      const expected = sixPlaces(impliedChance(closing) - impliedChance(pickOdds));
      for (const side of ['Over', 'Under'] as const) {
        // The other side present or missing changes nothing.
        for (const other of [-110, null]) {
          const close = side === 'Over' ? { line: 8.5, over: closing, under: other } : { line: 8.5, over: other, under: closing };
          for (const outcome of await gradeAgainstClose({ odds: pickOdds, side, line: 8.5 }, close)) {
            const label = `${side} ${pickOdds} vs ${closing}, other ${String(other)}`;
            assert.equal(outcome.status, 'computed', label);
            assert.equal(outcome.result?.clvRaw, expected, label);
            assert.equal(outcome.result?.beatsClosingLine, expected > 0, label);
            assert.equal(outcome.result?.clvVersion, CLV_CALCULATION_VERSION, label);
            if (pickOdds === closing) assert.equal(outcome.result?.clvRaw, 0, label);
          }
        }
      }
    }
  }
});

test('WORK-2026121563 AC1b: +150 against a +100 close is +10%, and AC12: +120 against -112 is +7.3756%', async () => {
  for (const outcome of await gradeAgainstClose({ odds: 150, side: 'Over', line: 8.5 }, { line: 8.5, over: 100, under: -120 })) {
    assert.deepEqual([outcome.result?.clvRaw, outcome.result?.clvPercent, outcome.result?.beatsClosingLine], [0.1, 10, true]);
  }
  for (const outcome of await gradeAgainstClose({ odds: 120, side: 'Over', line: 7.5 }, { line: 7.5, over: -112, under: -108 })) {
    assert.deepEqual([outcome.result?.clvRaw, outcome.result?.clvPercent, outcome.result?.beatsClosingLine], [0.073756, 7.3756, true]);
  }
  // A worse price than the close is below 0.
  for (const outcome of await gradeAgainstClose({ odds: -130, side: 'Over', line: 7.5 }, { line: 7.5, over: -112, under: -108 })) {
    assert.equal(outcome.result?.beatsClosingLine, false);
    assert.ok((outcome.result?.clvRaw ?? 0) < 0);
  }
});

test('WORK-2026121563 AC3/AC4: a different closing line gives no CLV, names both lines, and keeps the close', async () => {
  for (const [pickLine, closeLine, status] of [
    [7.5, 7, 'closing_line_moved'], [7.5, 8.5, 'closing_line_moved'], [8, '8.0', 'computed'], [8, 8, 'computed'],
    [null, 8.5, 'line_unknown'], [8.5, null, 'line_unknown'],
  ] as const) {
    for (const side of ['Over', 'Under'] as const) {
      for (const outcome of await gradeAgainstClose({ odds: -110, side, line: pickLine }, { line: closeLine, over: -120, under: -110 })) {
        const label = `${String(pickLine)} vs ${String(closeLine)}`;
        assert.equal(outcome.status, status, label);
        if (status === 'computed') {
          assert.equal(outcome.result?.clvRaw, side === 'Over' ? 0.021645 : 0, label);
          continue;
        }
        assert.equal(outcome.result, null, label);
        assert.equal(outcome.resolvedClosingLine?.over_odds, -120, label);
        assert.deepEqual(outcome.lineComparison, {
          pickLine, closingLine: typeof closeLine === 'string' ? Number(closeLine) : closeLine,
        }, label);
      }
    }
  }
});

test('WORK-2026121563 AC3/AC5: the line check covers props, spreads and team totals, and 8 equals 8.0', () => {
  assert.equal(compareLines(8, Number('8.0')), null);
  assert.equal(compareLines(24.5, 24.5), null, 'player prop at its own line');
  assert.equal(compareLines(24.5, 25.5), 'closing_line_moved', 'player prop moved');
  assert.equal(compareLines(-3.5, -3.5), null, 'home spread');
  assert.equal(compareLines(-3.5, -4), 'closing_line_moved', 'home spread moved');
  assert.equal(compareLines(3.5, 3), 'closing_line_moved', 'away spread moved');
  assert.equal(compareLines(110.5, 111.5), 'closing_line_moved', 'team total moved');
  assert.equal(compareLines(null, 3.5), 'line_unknown');
  assert.equal(compareLines(3.5, null), 'line_unknown');
});

test('WORK-2026121563 AC8: devig_mode comes from the close itself, also when the line moved', async () => {
  for (const [line, under, mode] of [
    [8.5, -110, 'PAIRED'], [8.5, null, 'FALLBACK_SINGLE_SIDED'], [9.5, -110, 'PAIRED'], [9.5, null, 'FALLBACK_SINGLE_SIDED'],
  ] as const) {
    for (const outcome of await gradeAgainstClose({ odds: -120, side: 'Over', line: 8.5 }, { line, over: -120, under })) {
      assert.equal(outcome.resolvedClosingLine?.devig_mode, mode, `${line} ${String(under)}`);
      assert.equal(outcome.status, line === 8.5 ? 'computed' : 'closing_line_moved');
    }
  }
});

test('WORK-2026121563 AC9: the retired MLB script refuses before loading any database client', () => {
  const script = fileURLToPath(new URL('../../../scripts/mlb-clv-resettlement.ts', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', 'tsx', script], {
    cwd: fileURLToPath(new URL('../../../', import.meta.url)),
    env: { PATH: process.env.PATH, SUPABASE_URL: 'http://127.0.0.1:1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr.trim(), 'MLB CLV resettlement disabled by WORK-2026121563. No settlements were read or written.');
});

test('WORK-2026121563 AC3/AC4: both prop sides use the linked market identity or the event history', async () => {
  const start = '2026-06-20T23:30:00.000Z';
  for (const linked of [true, false]) {
    for (const side of ['Over', 'Under']) {
      for (const [pickLine, closeLine, status] of [
        [24.5, 24.5, 'computed'], [24.5, 25.5, 'closing_line_moved'],
        [24.5, null, 'line_unknown'], [null, 24.5, 'line_unknown'],
      ] as const) {
        const repositories = createInMemoryRepositoryBundle();
        const pick = makeGameTotalPick({
          market: 'player_points_ou', market_type_id: 'player_points_ou', participant_id: 'player-id',
          selection: 'Player ' + side + ' 24.5', line: pickLine, odds: -105,
          metadata: linked ? { marketUniverseId: 'mu', eventStartTime: start } : {},
        });
        // The linked identity wins. Its cached odds do not override the fresh price in history.
        repositories.marketUniverse.findByIds = async () => [{
          provider_key: 'sgo', provider_event_id: 'linked-event', provider_participant_id: 'linked-player',
          provider_market_key: 'points-all-game-ou', closing_line: 99, closing_over_odds: -300,
          closing_under_odds: -300, last_offer_snapshot_at: start,
        } as never];
        const lookups: string[] = [];
        repositories.providerOffers.findClosingLine = async (query) => {
          lookups.push(query.providerEventId + '/' + query.providerParticipantId);
          const price = query.providerEventId === 'linked-event' ? 105 : -115;
          return { line: closeLine, over_odds: price, under_odds: price, provider_key: 'sgo', snapshot_at: start } as never;
        };
        const outcome = await computeCLVOutcome(pick, repositories, {
          preResolvedContext: { providerEventId: 'event', participantExternalId: 'player', eventStartTime: start },
        });
        assert.deepEqual(lookups, [linked ? 'linked-event/linked-player' : 'event/player']);
        assert.equal(outcome.status, status);
        if (status === 'computed') {
          assert.equal(outcome.result?.closingOdds, linked ? 105 : -115);
          assert.equal(outcome.result?.clvRaw, sixPlaces(impliedChance(linked ? 105 : -115) - impliedChance(-105)));
        } else {
          assert.equal(outcome.result, null);
          assert.deepEqual(outcome.lineComparison, { pickLine, closingLine: closeLine });
        }
      }
    }
  }
});

// ── WORK-2026122511: closing-line value for full-game moneylines and spreads ────────────

/** Knicks at Wizards, with the closes SGO's reader stores: one row per game, from the home side. */
async function seedKnicksAtWizards(
  close: Partial<{ line: number | null; key: string; provider: string; snapshotAt: string }> = {},
) {
  const repositories = createInMemoryRepositoryBundle();
  const add = (name: string) =>
    repositories.participants.upsertByExternalId({
      externalId: name.toUpperCase(),
      displayName: name,
      participantType: 'team',
      sport: 'NBA',
      league: 'NBA',
      metadata: {},
    });
  const [knicks, wizards] = [await add('Knicks'), await add('Wizards')];
  const event = await repositories.events.upsertByExternalId({
    externalId: 'nyk-was',
    sportId: 'NBA',
    // The feed's own name. The form writes "Knicks @ Wizards".
    eventName: 'New York Knicks vs. Washington Wizards',
    eventDate: '2026-12-17',
    status: 'completed',
    metadata: { starts_at: '2026-12-18T00:00:00.000Z' },
  });
  for (const [team, role] of [[knicks, 'away'], [wizards, 'home']] as const)
    await repositories.eventParticipants.upsert({ eventId: event.id, participantId: team.id, role });
  const offer = (market: string, line: number | null, overOdds: number, underOdds: number) => ({
    providerKey: close.provider ?? 'sgo',
    providerEventId: 'nyk-was',
    providerMarketKey: close.key ?? market,
    providerParticipantId: null,
    sportKey: 'NBA',
    line,
    overOdds,
    underOdds,
    devigMode: 'PAIRED' as const,
    isOpening: false,
    isClosing: false,
    snapshotAt: close.snapshotAt ?? '2026-12-17T23:50:00.000Z',
    idempotencyKey: `nyk-was:${market}`,
    bookmakerKey: 'pinnacle',
  });
  await repositories.providerOffers.upsertBatch([
    offer('points-all-game-sp', close.line === undefined ? 7.5 : close.line, -104, -116),
    offer('points-all-game-ml', null, 250, -310),
  ]);
  const pick = (
    team: typeof knicks,
    overrides: Partial<PickRecord>,
    metadata: Record<string, unknown> = {},
  ) =>
    makeGameTotalPick({
      sport_id: 'NBA',
      market_type_id: overrides.market ?? null,
      metadata: {
        sport: 'NBA',
        date: '2026-12-17',
        eventName: 'Knicks @ Wizards',
        teamId: team.id,
        team: team.display_name,
        player: '',
        participantResolution: {
          resolution: 'canonical',
          eventId: null,
          home: { participantId: wizards.id },
          away: { participantId: knicks.id },
          team: { participantId: team.id },
        },
        ...metadata,
      },
      ...overrides,
    });
  return { repositories, event, knicks, wizards, pick };
}

test('WORK-2026122511: a spread or moneyline is compared with its own team\'s closing price and line', async () => {
  const { repositories, knicks, wizards, pick } = await seedKnicksAtWizards();
  for (const [label, record, closingOdds, closingLine, clvRaw] of [
    // 116/216 - 110/210
    ['away spread', pick(knicks, { market: 'spread', selection: 'Knicks -7.5', line: -7.5, odds: -110 }), -116, -7.5, 0.013228],
    // 104/204 - 110/210
    ['home spread', pick(wizards, { market: 'spread', selection: 'Wizards +7.5', line: 7.5, odds: -110 }), -104, 7.5, -0.014006],
    // 310/410 - 280/380
    ['away moneyline', pick(knicks, { market: 'moneyline', selection: 'Knicks', line: null, odds: -280 }), -310, null, 0.019255],
    // 100/350 - 100/330
    ['home moneyline', pick(wizards, { market: 'moneyline', selection: 'Wizards', line: null, odds: 230 }), 250, null, -0.017316],
  ] as const) {
    const outcome = await computeCLVOutcome(record, repositories);
    assert.equal(outcome.status, 'computed', label);
    assert.equal(outcome.result?.closingOdds, closingOdds, label);
    assert.equal(outcome.result?.closingLine, closingLine, label);
    assert.equal(outcome.result?.clvRaw, clvRaw, label);
    assert.equal(outcome.result?.beatsClosingLine, clvRaw > 0, label);
    assert.equal(outcome.close?.source, 'pinnacle_closing', label);
  }
});

test('WORK-2026122511: a moved spread keeps both lines from the pick\'s side and gives no value', async () => {
  const { repositories, knicks, wizards, pick } = await seedKnicksAtWizards();
  for (const [team, line, closingLine] of [
    [knicks, -7, -7.5],
    [wizards, 7, 7.5],
    // The right number on the wrong side is another line, not a match.
    [knicks, 7.5, -7.5],
    [wizards, -7.5, 7.5],
  ] as const) {
    const outcome = await computeCLVOutcome(
      pick(team, { market: 'spread', selection: `${team.display_name} ${line}`, line, odds: -120 }),
      repositories,
    );
    assert.equal(outcome.status, 'closing_line_moved');
    assert.equal(outcome.result, null);
    assert.deepEqual(outcome.lineComparison, { pickLine: line, closingLine });
    // The evidence row keeps the price as it was stored, from the home side.
    assert.equal(outcome.resolvedClosingLine?.line, 7.5);
  }
});

test('WORK-2026122511: a pick\'em spread matches on both sides', async () => {
  const { repositories, knicks, wizards, pick } = await seedKnicksAtWizards({ line: 0 });
  for (const team of [knicks, wizards]) {
    const outcome = await computeCLVOutcome(
      pick(team, { market: 'spread', selection: `${team.display_name} PK`, line: 0, odds: -110 }),
      repositories,
    );
    assert.equal(outcome.status, 'computed');
    assert.ok(Object.is(outcome.result?.closingLine, 0), 'never -0');
  }
});

test('WORK-2026122511: a team close that cannot be trusted gives no value', async () => {
  for (const [label, close, market, line, status] of [
    ['a spread saved with no line', { line: null }, 'spread', -7.5, 'line_unknown'],
    ['an old price', { snapshotAt: '2026-12-17T22:00:00.000Z' }, 'spread', -7.5, 'stale_closing_line'],
    ['an old price', { snapshotAt: '2026-12-17T22:00:00.000Z' }, 'moneyline', null, 'stale_closing_line'],
    ['a price from during the game', { snapshotAt: '2026-12-18T00:10:00.000Z' }, 'moneyline', null, 'missing_closing_line'],
    // The Odds API saves one row for each team under this name, so its sides cannot be read.
    ['another feed\'s rows', { key: 'moneyline', provider: 'odds-api' }, 'moneyline', null, 'missing_closing_line'],
    ['another feed\'s rows', { key: 'spread', provider: 'odds-api' }, 'spread', -7.5, 'missing_closing_line'],
  ] as const) {
    const { repositories, knicks, pick } = await seedKnicksAtWizards(close);
    const outcome = await computeCLVOutcome(
      pick(knicks, { market, selection: 'Knicks', line, odds: -110 }),
      repositories,
    );
    assert.equal(outcome.status, status, `${label}, ${market}`);
    assert.equal(outcome.result, null);
  }
});

test('WORK-2026122511: without one certain side for the pick\'s team there is no value', async () => {
  const { repositories, event, knicks, pick } = await seedKnicksAtWizards();
  const spread = { market: 'spread', selection: 'Knicks -7.5', line: -7.5, odds: -110 };
  const context = {
    preResolvedContext: {
      providerEventId: 'nyk-was',
      eventStartTime: '2026-12-18T00:00:00.000Z',
      participantExternalId: null,
    },
  };
  assert.equal(
    (await computeCLVOutcome(pick(knicks, spread), repositories, context)).status,
    'missing_selection_side',
  );
  assert.equal(await resolvePickTeamSide(pick(knicks, spread), event.id, repositories), 'away');
  const [link] = await repositories.eventParticipants.listByEvent(event.id);
  for (const roles of [['home', 'away'], ['competitor'], []]) {
    const eventParticipants = Object.assign(Object.create(repositories.eventParticipants), {
      listByEvent: async () => roles.map((role) => ({ ...link!, participant_id: knicks.id, role })),
    });
    assert.equal(
      await resolvePickTeamSide(pick(knicks, spread), event.id, { ...repositories, eventParticipants }),
      null,
      `roles: ${roles.join(', ')}`,
    );
  }
});

test('WORK-2026122511: a first-half moneyline saved as a moneyline is not compared with the full game', async () => {
  const { repositories, knicks, pick } = await seedKnicksAtWizards();
  const outcome = await computeCLVOutcome(
    pick(knicks, { market: 'moneyline', selection: 'Knicks', line: null, odds: -200 }, { marketType: '1h_moneyline' }),
    repositories,
  );
  assert.equal(outcome.status, 'missing_selection_side');
  assert.equal(outcome.result, null);
});

// ── WORK-2026122511: a price is a close only when it came from the pick's own feed ──────

/** The same Knicks at Wizards row as SGO's reader stores, with only what the case changes. */
function feedOffer(
  market: 'points-all-game-sp' | 'points-all-game-ml',
  key: string,
  overrides: Partial<{ providerKey: string; bookmakerKey: string | null; snapshotAt: string; overOdds: number; underOdds: number }> = {},
) {
  return {
    providerKey: 'sgo',
    providerEventId: 'nyk-was',
    providerMarketKey: market,
    providerParticipantId: null,
    sportKey: 'NBA',
    line: market === 'points-all-game-sp' ? 7.5 : null,
    overOdds: -104,
    underOdds: -116,
    devigMode: 'PAIRED' as const,
    isOpening: false,
    isClosing: false,
    snapshotAt: '2026-12-17T23:50:00.000Z',
    idempotencyKey: key,
    bookmakerKey: 'pinnacle' as string | null,
    ...overrides,
  };
}

const TEAM_MARKETS = [
  ['points-all-game-sp', { market: 'spread', selection: 'Knicks -7.5', line: -7.5, odds: -110 }],
  ['points-all-game-ml', { market: 'moneyline', selection: 'Knicks', line: null, odds: -110 }],
] as const;

test('WORK-2026122511: another feed\'s price under SGO\'s own key is never a close', async () => {
  for (const [market, record] of TEAM_MARKETS) {
    for (const bookmakerKey of ['pinnacle', 'fanatics', null]) {
      for (const [providerKey, status] of [['sgo', 'computed'], ['other-feed', 'missing_closing_line']] as const) {
        const { repositories, knicks, pick } = await seedKnicksAtWizards({ key: 'unrelated' });
        await repositories.providerOffers.upsertBatch([feedOffer(market, 'row', { providerKey, bookmakerKey })]);
        const outcome = await computeCLVOutcome(pick(knicks, record), repositories);
        const label = `${market}, ${bookmakerKey}, ${providerKey}`;
        assert.equal(outcome.status, status, label);
        if (providerKey === 'sgo') {
          assert.equal(outcome.closingSourceVerification?.isVerified, true, label);
          assert.equal(outcome.result?.closingOdds, -116, label);
        } else {
          assert.equal(outcome.result, null, label);
          assert.equal(outcome.closingSourceVerification, undefined, label);
          assert.equal(outcome.resolvedClosingLine, undefined, label);
        }
      }
    }
  }
});

test('WORK-2026122511: with both feeds saved, SGO\'s own close is used whatever the order, time or book', async () => {
  const foreignTimes = ['2026-12-17T23:45:00.000Z', '2026-12-17T23:50:00.000Z', '2026-12-17T23:58:00.000Z'];
  for (const [market, record] of TEAM_MARKETS) {
    for (const ownBook of ['pinnacle', 'fanatics', null]) {
      for (const foreignBook of ['pinnacle', 'fanatics', null]) {
        for (const snapshotAt of foreignTimes) {
          for (const foreignFirst of [true, false]) {
            const own = feedOffer(market, 'm-own', { bookmakerKey: ownBook });
            // Keys on both sides of SGO's, so neither wins a tie by its key alone.
            const foreign = ['a-foreign', 'z-foreign'].map((key) =>
              feedOffer(market, key, { providerKey: 'other-feed', bookmakerKey: foreignBook, snapshotAt, overOdds: 300, underOdds: -400 }));
            const { repositories, knicks, pick } = await seedKnicksAtWizards({ key: 'unrelated' });
            for (const offer of foreignFirst ? [...foreign, own] : [own, ...foreign])
              await repositories.providerOffers.upsertBatch([offer]);
            const outcome = await computeCLVOutcome(pick(knicks, record), repositories);
            const label = JSON.stringify({ market, ownBook, foreignBook, snapshotAt, foreignFirst });
            assert.equal(outcome.status, 'computed', label);
            assert.equal(outcome.result?.closingOdds, -116, label);
            assert.equal(outcome.result?.providerKey, 'sgo', label);
            assert.equal(outcome.closingSourceVerification?.providerKey, 'sgo', label);
            assert.equal(outcome.resolvedClosingLine?.provider_key, 'sgo', label);
            assert.equal(outcome.close?.source, ownBook === 'pinnacle' ? 'pinnacle_closing' : 'consensus_closing', label);
          }
        }
      }
    }
  }
});

test('WORK-2026122511: a foreign price does not change which SGO price is the close', async () => {
  const old = '2026-12-17T22:00:00.000Z';
  const foreign = (market: 'points-all-game-sp' | 'points-all-game-ml', bookmakerKey: string) =>
    feedOffer(market, `foreign:${bookmakerKey}`, { providerKey: 'other-feed', bookmakerKey, snapshotAt: '2026-12-17T23:59:00.000Z', underOdds: -400 });
  for (const [market, record] of TEAM_MARKETS) {
    for (const [label, own, closingOdds] of [
      ['Pinnacle before a newer book', [
        feedOffer(market, 'p', { snapshotAt: '2026-12-17T23:40:00.000Z', underOdds: -120 }),
        feedOffer(market, 'f', { bookmakerKey: 'fanatics', snapshotAt: '2026-12-17T23:55:00.000Z', underOdds: -130 }),
      ], -120],
      ['a fresh book before an old Pinnacle', [
        feedOffer(market, 'p', { snapshotAt: old, underOdds: -120 }),
        feedOffer(market, 'f', { bookmakerKey: 'fanatics', underOdds: -130 }),
      ], -130],
      ['never SGO\'s own opening or closing price', [
        feedOffer(market, 'x:open'), feedOffer(market, 'x:close'),
        feedOffer(market, 'x:live', { bookmakerKey: 'fanatics', snapshotAt: '2026-12-17T23:45:00.000Z', underOdds: -130 }),
      ], -130],
      ['an old SGO price only', [feedOffer(market, 'p', { snapshotAt: old })], null],
      ['an SGO price from during the game only', [feedOffer(market, 'p', { snapshotAt: '2026-12-18T00:05:00.000Z' })], null],
    ] as const) {
      for (const others of [[], [foreign(market, 'pinnacle')], [foreign(market, 'fanatics')]]) {
        const { repositories, knicks, pick } = await seedKnicksAtWizards({ key: 'unrelated' });
        await repositories.providerOffers.upsertBatch([...own, ...others]);
        const outcome = await computeCLVOutcome(pick(knicks, record), repositories);
        const name = `${label}, ${market}, ${others[0]?.bookmakerKey ?? 'one feed'}`;
        assert.equal(outcome.result?.closingOdds ?? null, closingOdds, name);
        assert.equal(outcome.status === 'computed', closingOdds !== null, name);
      }
    }
  }
});

test('WORK-2026122511: a foreign price gives no close when the saved prices can\'t be read by feed', async () => {
  const { repositories, knicks, pick } = await seedKnicksAtWizards({ key: 'unrelated' });
  await repositories.providerOffers.upsertBatch([
    feedOffer('points-all-game-sp', 'own', {}),
    feedOffer('points-all-game-sp', 'foreign', { providerKey: 'other-feed', snapshotAt: '2026-12-17T23:58:00.000Z' }),
  ]);
  const { closingPrices, ...without } = repositories;
  assert.ok(closingPrices);
  const outcome = await computeCLVOutcome(pick(knicks, TEAM_MARKETS[0][1]), without);
  assert.equal(outcome.status, 'missing_closing_line');
  assert.equal(outcome.result, null);
});

test('WORK-2026122511: a player prop, a game total and a linked pick also refuse another feed\'s price', async () => {
  const start = '2026-12-18T00:00:00.000Z';
  for (const [label, market, participant, metadata] of [
    ['player prop', 'points-all-game-ou', 'PLAYER', {}],
    ['game total', 'game_total_ou', null, {}],
    ['linked', 'points-all-game-ou', 'PLAYER', { marketUniverseId: 'mu', eventStartTime: start }],
  ] as const) {
    for (const withOwn of [false, true]) {
      const repositories = createInMemoryRepositoryBundle();
      repositories.marketUniverse.findByIds = async () => [{
        provider_key: 'sgo', provider_event_id: 'nyk-was', provider_participant_id: participant, provider_market_key: market,
      } as never];
      const base = { providerMarketKey: market, providerParticipantId: participant, line: 24.5 };
      await repositories.providerOffers.upsertBatch([
        { ...feedOffer('points-all-game-sp', 'foreign', { providerKey: 'other-feed', snapshotAt: '2026-12-17T23:58:00.000Z', overOdds: 300 }), ...base },
        ...(withOwn ? [{ ...feedOffer('points-all-game-sp', 'own', { overOdds: -120 }), ...base }] : []),
        // SGO's newer price for somebody else is not this pick's either.
        { ...feedOffer('points-all-game-sp', 'else', { snapshotAt: '2026-12-17T23:57:00.000Z', overOdds: 250 }), ...base, providerParticipantId: 'SOMEBODY_ELSE' },
      ]);
      const outcome = await computeCLVOutcome(
        makeGameTotalPick({ market, market_type_id: market, selection: 'Over 24.5', line: 24.5, odds: -110, metadata }),
        repositories,
        { preResolvedContext: { providerEventId: 'nyk-was', participantExternalId: participant, eventStartTime: start } },
      );
      assert.equal(outcome.status, withOwn ? 'computed' : 'missing_closing_line', label);
      assert.equal(outcome.result?.closingOdds ?? null, withOwn ? -120 : null, label);
    }
  }
});
