import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import { mapSGOStatus } from './entity-resolver.js';
import {
  SGO_MARKET_KEY_TO_CANONICAL_ID,
  RESULT_SCORE_CHANGED_RUN_TYPE,
  resolveAndInsertResults,
  resolveFullGameTeamScores,
} from './results-resolver.js';
import type { SGOEventResult } from './sgo-fetcher.js';

/*
 * UTV2-1287 — finalization/results funnel telemetry.
 *
 * game_results was frozen while the watchdog kept restarting the ingestor mid
 * finalized-repoll. After the watchdog fix, results flow again — but a residual
 * of finished MLB games never reach status='completed', so their results are
 * silently skipped. These tests pin the diagnostic behavior added to
 * resolveAndInsertResults: the event-gate skip is attributed to the correct
 * reason (mapping miss vs status-transition gap) and the funnel is logged,
 * with NO change to insert behavior.
 */

interface FakeEvent {
  id: string;
  status: string;
}

// WORK-2026121511: team and game results are saved only when both linked teams carry the
// feed's own ids, so every fixture names them.
const TEAM_IDS = { home_team_external_id: 'HOSTS_NBA', away_team_external_id: 'VISITORS_NBA' };
const HOME_AWAY_SIDES = [
  { participant_id: 'p-home', role: 'home' },
  { participant_id: 'p-away', role: 'away' },
];
const findFakeEvent = (events: Record<string, FakeEvent | null>, externalId: string) => {
  const event = events[externalId];
  return event ? { ...event, metadata: TEAM_IDS } : null;
};
const catalogOf = (home: string, away: string) => async (externalId: string) => {
  const id = { HOSTS_NBA: home, VISITORS_NBA: away }[externalId];
  return id ? ({ id, participant_type: 'team' } as never) : null;
};

function makeResult(
  providerEventId: string,
  markets = 1,
): SGOEventResult {
  return {
    providerEventId,
    status: { finalized: true } as SGOEventResult['status'],
    playerStats: [],
    resolvedEvent: null,
    scoredMarkets: Array.from({ length: markets }, (_, i) => ({
      oddId: `points-all-game-ou-${i}`,
      baseMarketKey: 'points-all-game-ou',
      providerParticipantId: null, // game-line market → inserts without a participant
      providerSide: null, // stat entity `all` → genuinely game-scoped (UTV2-1868)
      score: 5 + i,
      scoringSupported: true,
    })),
  };
}

function makeRepositories(eventsByExternalId: Record<string, FakeEvent | null>) {
  const inserts: Array<{ eventId: string; marketKey: string }> = [];
  const repositories = {
    events: {
      findByExternalId: async (externalId: string) => findFakeEvent(eventsByExternalId, externalId),
    },
    participants: { findByExternalId: catalogOf('p-home', 'p-away') },
    eventParticipants: { listByEvent: async () => HOME_AWAY_SIDES },
    gradeResults: {
      insert: async (row: { eventId: string; marketKey: string }) => {
        inserts.push({ eventId: row.eventId, marketKey: row.marketKey });
        return row;
      },
    },
  } as unknown as Parameters<typeof resolveAndInsertResults>[1];
  return { repositories, inserts };
}

test('UTV2-1287: a completed event inserts results and counts as completed', async () => {
  const { repositories, inserts } = makeRepositories({
    EVT_DONE: { id: 'evt-done', status: 'completed' },
  });
  const summary = await resolveAndInsertResults([makeResult('EVT_DONE', 2)], repositories);

  assert.equal(summary.processedEvents, 1);
  assert.equal(summary.completedEvents, 1);
  assert.equal(summary.insertedResults, 2);
  assert.equal(summary.skippedEventNotFound, 0);
  assert.equal(summary.skippedEventNotCompleted, 0);
  assert.equal(inserts.length, 2);
});

test('UTV2-1287: a finished event still in_progress is attributed to skippedEventNotCompleted (the residual)', async () => {
  const { repositories, inserts } = makeRepositories({
    EVT_STUCK: { id: 'evt-stuck', status: 'in_progress' },
  });
  const summary = await resolveAndInsertResults([makeResult('EVT_STUCK', 3)], repositories);

  assert.equal(summary.completedEvents, 0);
  assert.equal(summary.insertedResults, 0);
  assert.equal(summary.skippedEventNotCompleted, 1, 'status-transition gap is its own reason');
  assert.equal(summary.skippedEventNotFound, 0);
  assert.equal(summary.skippedResults, 3, 'all 3 markets skipped');
  assert.equal(inserts.length, 0, 'no game_results inserted for a non-completed event');
});

test('UTV2-1287: an unmapped providerEventId is attributed to skippedEventNotFound', async () => {
  const { repositories } = makeRepositories({}); // no event rows
  const summary = await resolveAndInsertResults([makeResult('EVT_MISSING', 1)], repositories);

  assert.equal(summary.skippedEventNotFound, 1, 'mapping miss is its own reason');
  assert.equal(summary.skippedEventNotCompleted, 0);
  assert.equal(summary.completedEvents, 0);
  assert.equal(summary.insertedResults, 0);
});

test('UTV2-1287: the funnel telemetry line is emitted with the full breakdown', async () => {
  const { repositories } = makeRepositories({
    EVT_DONE: { id: 'evt-done', status: 'completed' },
    EVT_STUCK: { id: 'evt-stuck', status: 'in_progress' },
  });
  const infos: string[] = [];
  const summary = await resolveAndInsertResults(
    [makeResult('EVT_DONE', 1), makeResult('EVT_STUCK', 1), makeResult('EVT_MISSING', 1)],
    repositories,
    { warn: () => {}, info: (m?: unknown) => infos.push(String(m)) },
  );

  // 3 finalized results in: 1 completed+inserted, 1 not-completed, 1 not-found.
  assert.equal(summary.processedEvents, 3);
  assert.equal(summary.completedEvents, 1);
  assert.equal(summary.insertedResults, 1);
  assert.equal(summary.skippedEventNotCompleted, 1);
  assert.equal(summary.skippedEventNotFound, 1);

  const line = infos.find((m) => m.includes('[results-telemetry]'));
  assert.ok(line, `expected a [results-telemetry] funnel line; got: ${infos.join(' | ')}`);
  assert.match(line!, /finalized_results_in=3/);
  assert.match(line!, /completed=1/);
  assert.match(line!, /inserted=1/);
  assert.match(line!, /skipped_event_not_found=1/);
  assert.match(line!, /skipped_event_not_completed=1/);
});

/*
 * UTV2-1889 — the SGO submission-to-result journey.
 *
 * Three defects were proven against shipped code and are repaired together here,
 * because each one alone leaves the journey broken:
 *   A. the game-line canonical table was keyed to a shape the normalizer cannot emit
 *   B. a moneyline `actual_value` was the raw team score, not an outcome
 *   D. no stored game-line row carried the side its score belongs to
 *
 * The load-bearing assertion in this block is the *last* one: an event whose side
 * cannot be resolved writes nothing. Guessing there would silently attribute a win
 * to a team that was never attested.
 */

function makeMoneylineResult(
  providerEventId: string,
  homeScore: number,
  awayScore: number,
  options: { omitAway?: boolean } = {},
): SGOEventResult {
  const markets = [
    {
      oddId: 'points-home-game-ml-home',
      baseMarketKey: 'points-all-game-ml',
      providerParticipantId: null,
      providerSide: 'home' as const,
      score: homeScore,
      scoringSupported: true,
    },
    {
      oddId: 'points-away-game-ml-away',
      baseMarketKey: 'points-all-game-ml',
      providerParticipantId: null,
      providerSide: 'away' as const,
      score: awayScore,
      scoringSupported: true,
    },
  ];
  return {
    providerEventId,
    status: { finalized: true } as SGOEventResult['status'],
    playerStats: [],
    resolvedEvent: null,
    scoredMarkets: options.omitAway ? [markets[0]!] : markets,
  };
}

function makeSidedRepositories(
  eventsByExternalId: Record<string, FakeEvent | null>,
  sides: Array<{ participant_id: string; role: string }>,
) {
  const inserts: Array<{
    eventId: string;
    participantId: string | null;
    marketKey: string;
    actualValue: number;
  }> = [];
  const repositories = {
    events: {
      findByExternalId: async (externalId: string) => findFakeEvent(eventsByExternalId, externalId),
    },
    participants: { findByExternalId: catalogOf('p-home', 'p-away') },
    eventParticipants: { listByEvent: async () => sides },
    gradeResults: {
      insert: async (row: {
        eventId: string;
        participantId: string | null;
        marketKey: string;
        actualValue: number;
      }) => {
        inserts.push(row);
        return row;
      },
    },
  } as unknown as Parameters<typeof resolveAndInsertResults>[1];
  return { repositories, inserts };
}

test('UTV2-1889 (gaps A+B+D): a moneyline writes an outcome per side, attributed to the team', async () => {
  const { repositories, inserts: allInserts } = makeSidedRepositories(
    { EVT_ML: { id: 'evt-ml', status: 'completed' } },
    HOME_AWAY_SIDES,
  );
  const summary = await resolveAndInsertResults(
    [makeMoneylineResult('EVT_ML', 5, 3)],
    repositories,
  );
  // WORK-2026121512: the same two scores also produce one margin row per team.
  const inserts = allInserts.filter((row) => row.marketKey !== 'game_spread_margin');

  assert.equal(summary.insertedResults, 4);
  assert.equal(summary.skippedMoneylineOutcomeUnresolved, 0);
  assert.equal(inserts.length, 2);

  // Gap A: the key is the one the normalizer can actually emit, mapped to the one
  // grading actually reads. Neither `points-all-game-ml` nor `game_ml_mlb` appears.
  assert.deepEqual(
    [...new Set(inserts.map((row) => row.marketKey))],
    ['game_moneyline_win'],
  );

  const home = inserts.find((row) => row.participantId === 'p-home');
  const away = inserts.find((row) => row.participantId === 'p-away');

  // Gap D: every row says whose result it is.
  assert.ok(home, 'the home side must be attributed');
  assert.ok(away, 'the away side must be attributed');

  // Gap B: the value is the outcome of the comparison, not either raw score.
  assert.equal(home!.actualValue, 1);
  assert.equal(away!.actualValue, 0);
  assert.ok(
    !inserts.some((row) => row.actualValue === 5 || row.actualValue === 3),
    'no raw team score may reach an outcome-keyed row',
  );
});

test('UTV2-1889: a tied moneyline is a push on both sides, not a win for whoever was read first', async () => {
  const { repositories, inserts: allInserts } = makeSidedRepositories(
    { EVT_TIE: { id: 'evt-tie', status: 'completed' } },
    HOME_AWAY_SIDES,
  );
  await resolveAndInsertResults([makeMoneylineResult('EVT_TIE', 2, 2)], repositories);
  const inserts = allInserts.filter((row) => row.marketKey === 'game_moneyline_win');

  assert.equal(inserts.length, 2);
  assert.deepEqual(
    inserts.map((row) => row.actualValue),
    [0.5, 0.5],
  );
});

test('UTV2-1889: a half-scored event writes nothing — the outcome is never inferred from one side', async () => {
  const { repositories, inserts } = makeSidedRepositories(
    { EVT_HALF: { id: 'evt-half', status: 'completed' } },
    HOME_AWAY_SIDES,
  );
  const summary = await resolveAndInsertResults(
    [makeMoneylineResult('EVT_HALF', 5, 0, { omitAway: true })],
    repositories,
  );

  assert.equal(inserts.length, 0, 'a lone side cannot establish a winner');
  assert.equal(summary.insertedResults, 0);
  assert.equal(summary.skippedMoneylineOutcomeUnresolved, 1);
});

test('UTV2-1889: an unresolvable side writes nothing and is never guessed', async () => {
  // The event has no event_participants rows at all — exactly the shape of the
  // 3,000+ historical game-line rows that carry no participant.
  const { repositories, inserts } = makeSidedRepositories(
    { EVT_NOSIDES: { id: 'evt-nosides', status: 'completed' } },
    [],
  );
  const summary = await resolveAndInsertResults(
    [makeMoneylineResult('EVT_NOSIDES', 5, 3)],
    repositories,
  );

  assert.equal(inserts.length, 0, 'no row may be written for an unattributable side');
  assert.equal(summary.skippedTeamSideUnresolved, 2);
  assert.equal(summary.insertedResults, 0);
});

test('UTV2-1889: a game total is untouched by the moneyline path — its raw value is its value', async () => {
  const { repositories, inserts } = makeSidedRepositories(
    { EVT_DONE: { id: 'evt-done', status: 'completed' } },
    HOME_AWAY_SIDES,
  );
  await resolveAndInsertResults([makeResult('EVT_DONE', 1)], repositories);

  assert.equal(inserts.length, 1);
  assert.equal(inserts[0]!.marketKey, 'game_total_ou');
  assert.equal(inserts[0]!.actualValue, 5, 'a total is a quantity, not an outcome');
  assert.equal(inserts[0]!.participantId, null, 'a total belongs to the game, not a side');
});

/*
 * WORK-2026121512: a usable result for every full-game team bet. These run against the
 * shipped in-memory store, so duplicate handling and status changes are the real ones.
 * Every game here is invented.
 */

type Market = SGOEventResult['scoredMarkets'][number];
const teamScore = (bet: 'sp' | 'ml', side: 'home' | 'away', score: number): Market => ({
  oddId: `points-${side}-game-${bet}-${side}`,
  baseMarketKey: `points-all-game-${bet}`,
  providerParticipantId: null,
  providerSide: side,
  score,
  scoringSupported: true,
});
const totalScore = (score: number): Market => ({
  oddId: 'points-all-game-ou-over',
  baseMarketKey: 'points-all-game-ou',
  providerParticipantId: null,
  providerSide: null,
  score,
  scoringSupported: true,
});
const fullGame = (home: number, away: number): Market[] => [
  teamScore('sp', 'home', home),
  teamScore('sp', 'away', away),
  teamScore('ml', 'home', home),
  teamScore('ml', 'away', away),
  totalScore(home + away),
];
const finalResult = (scoredMarkets: Market[], status = {}): SGOEventResult => ({
  providerEventId: 'GAME_1',
  status: { finalized: true, ...status } as SGOEventResult['status'],
  playerStats: [],
  resolvedEvent: null,
  scoredMarkets,
});

async function storedGame(sportId = 'NBA') {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const event = await repositories.events.upsertByExternalId({
    externalId: 'GAME_1',
    sportId,
    eventName: 'Visitors vs. Hosts',
    eventDate: '2026-12-20',
    status: 'completed',
    metadata: TEAM_IDS,
  });
  repositories.participants.findByExternalId = catalogOf('team-home', 'team-away');
  for (const role of ['home', 'away'] as const) {
    await repositories.eventParticipants.upsert({
      eventId: event.id,
      participantId: `team-${role}`,
      role,
    });
  }
  const value = async (marketKey: string, participantId: string | null) =>
    (await repositories.gradeResults.findResult({ eventId: event.id, participantId, marketKey }))
      ?.actual_value;
  const changeRecords = () =>
    repositories.runs.listByType(RESULT_SCORE_CHANGED_RUN_TYPE, 100);
  return { repositories, event, value, changeRecords };
}

test('WORK-2026121512: both full-game scores give each team a signed margin', async () => {
  const { repositories, value } = await storedGame();
  const summary = await resolveAndInsertResults([finalResult(fullGame(107, 106))], repositories);

  assert.equal(await value('game_spread_margin', 'team-home'), 1);
  assert.equal(await value('game_spread_margin', 'team-away'), -1);
  assert.equal(await value('game_total_ou', null), 213);
  assert.equal(await value('game_moneyline_win', 'team-home'), 1);
  assert.equal(await value('game_moneyline_win', 'team-away'), 0);
  assert.equal(await value('points-all-game-sp', 'team-home'), 107, 'the raw score keeps its own key');
  assert.equal(summary.errors, 0);
});

test('WORK-2026121512: a level game stores a margin of 0 for both teams', async () => {
  const { repositories, value } = await storedGame('NFL');
  await resolveAndInsertResults([finalResult(fullGame(20, 20))], repositories);
  assert.ok(Object.is(await value('game_spread_margin', 'team-home'), 0));
  assert.ok(Object.is(await value('game_spread_margin', 'team-away'), 0));
});

test('WORK-2026121512: one missing score writes no margin', async () => {
  const { repositories, value } = await storedGame();
  await resolveAndInsertResults([finalResult([teamScore('sp', 'home', 107)])], repositories);
  assert.equal(await value('game_spread_margin', 'team-home'), undefined);
  assert.equal(await value('game_spread_margin', 'team-away'), undefined);
});

test('WORK-2026121512: scores that disagree write no total, moneyline or margin', async () => {
  const contradictions: Record<string, Market[]> = {
    'spread and moneyline': [...fullGame(107, 106).slice(0, 2), teamScore('ml', 'home', 105), teamScore('ml', 'away', 106), totalScore(213)],
    'total is not the sum': [...fullGame(107, 106).slice(0, 4), totalScore(214)],
  };
  for (const [name, markets] of Object.entries(contradictions)) {
    const { repositories, value } = await storedGame();
    const summary = await resolveAndInsertResults([finalResult(markets)], repositories);
    assert.equal(summary.eventsWithConflictingScores, 1, name);
    for (const key of ['game_spread_margin', 'game_moneyline_win']) {
      assert.equal(await value(key, 'team-home'), undefined, `${name}: ${key}`);
    }
    assert.equal(await value('game_total_ou', null), undefined, name);
  }
});

test('WORK-2026121512: period scores are never read as full-game scores', () => {
  const period = { ...teamScore('sp', 'home', 67), baseMarketKey: 'points-all-reg-sp' };
  assert.deepEqual(resolveFullGameTeamScores([period, ...fullGame(105, 104)]), {
    status: 'ok',
    home: 105,
    away: 104,
  });
});

test('WORK-2026121512: an NHL game that could have been a shootout is held', async () => {
  for (const [home, away, held] of [[3, 2, true], [2, 2, true], [4, 2, false]] as const) {
    const { repositories, value } = await storedGame('NHL');
    const summary = await resolveAndInsertResults([finalResult(fullGame(home, away))], repositories);
    assert.equal(summary.eventsHeldForShootout, held ? 1 : 0, `${home}-${away}`);
    assert.equal(await value('game_spread_margin', 'team-home'), held ? undefined : 2);
    assert.equal(await value('game_moneyline_win', 'team-home'), held ? undefined : 1);
    assert.equal(await value('game_total_ou', null), held ? undefined : 6);
  }
  const oneSided = await storedGame('NHL');
  await resolveAndInsertResults([finalResult([totalScore(5)])], oneSided.repositories);
  assert.equal(await oneSided.value('game_total_ou', null), undefined, 'an unknown margin is held too');
});

test('WORK-2026121512: a changed score keeps the stored result and is recorded once', async () => {
  const { repositories, value, changeRecords } = await storedGame();
  const poll = (home: number, away: number) =>
    resolveAndInsertResults([finalResult(fullGame(home, away))], repositories);

  await poll(107, 106);
  await poll(107, 106);
  assert.equal((await changeRecords()).length, 0, 'an unchanged score records nothing');

  const first = await poll(107, 109);
  await poll(107, 109);
  const records = await changeRecords();
  assert.equal(first.scoreChangeRecords, 1);
  assert.equal(records.length, 1, 'the same change is not recorded again on later polls');
  const details = records[0]!.details as Record<string, unknown>;
  assert.equal(details['eventName'], 'Visitors vs. Hosts');
  assert.equal(details['providerEventId'], 'GAME_1');
  assert.equal(await value('game_spread_margin', 'team-home'), 1, 'the stored margin is kept');
  assert.equal(await value('game_total_ou', null), 213, 'the stored total is kept');

  await poll(107, 110);
  assert.equal((await changeRecords()).length, 2, 'a further change is a new record');
});

test('WORK-2026121512: cancelled and postponed games', async () => {
  const status = (fields: Record<string, boolean>) =>
    ({ started: false, completed: false, cancelled: false, ended: false, live: false, delayed: false, finalized: false, oddsAvailable: false, ...fields }) as NonNullable<SGOEventResult['status']>;
  assert.equal(mapSGOStatus(status({ cancelled: true })), 'cancelled');
  assert.equal(mapSGOStatus(status({ cancelled: true, finalized: true })), 'cancelled');
  assert.equal(mapSGOStatus(status({ delayed: true })), 'postponed');
  assert.equal(mapSGOStatus(status({ delayed: true, finalized: true })), 'postponed', 'never started, so no result');
  assert.equal(mapSGOStatus(status({ delayed: true, started: true })), 'scheduled');
  assert.equal(mapSGOStatus(status({ delayed: true, started: true, live: true })), 'in_progress');
  assert.equal(mapSGOStatus(status({})), 'scheduled');

  // A completed row plus a feed that now says cancelled still writes nothing.
  const { repositories, value } = await storedGame();
  await resolveAndInsertResults([finalResult(fullGame(107, 106), { cancelled: true })], repositories);
  assert.equal(await value('game_total_ou', null), undefined);

  // The same for a game that was delayed and never started.
  const neverStarted = await storedGame();
  await resolveAndInsertResults([finalResult(fullGame(0, 0), { delayed: true, started: false })], neverStarted.repositories);
  assert.equal(await neverStarted.value('game_total_ou', null), undefined);
  await resolveAndInsertResults([finalResult(fullGame(107, 106), { delayed: true, started: true })], neverStarted.repositories);
  assert.equal(await neverStarted.value('game_total_ou', null), 213, 'delayed, then played');

  // Postponed, then rescheduled and played.
  const game = (
    eventDate: string,
    fields: Record<string, boolean>,
  ): Parameters<typeof repositories.events.upsertByExternalId>[0] => ({
    externalId: 'GAME_2',
    sportId: 'NBA',
    eventName: 'Visitors vs. Hosts',
    eventDate,
    status: mapSGOStatus(status(fields)),
    metadata: {},
  });
  assert.equal((await repositories.events.upsertByExternalId(game('2026-12-20', { delayed: true }))).status, 'postponed');
  assert.equal((await repositories.events.upsertByExternalId(game('2026-12-28', { started: true, finalized: true }))).status, 'completed');
});

test('WORK-2026121512: a half or quarter prop is never stored as the full-game result', () => {
  for (const [key, canonical] of Object.entries(SGO_MARKET_KEY_TO_CANONICAL_ID)) {
    assert.match(key, /-all-game-ou$/, `${key} must not settle ${canonical}`);
  }
});

test('WORK-2026121512: a side linked to two teams, or one team on both sides, gets no result', async () => {
  for (const [participantId, role] of [['team-wrong', 'home'], ['team-home', 'away']] as const) {
    const { repositories, event, value } = await storedGame();
    if (role === 'away') {
      repositories.eventParticipants.listByEvent = async () =>
        (['home', 'away'] as const).map((side) => ({ event_id: event.id, participant_id: participantId, role: side })) as never;
    } else {
      await repositories.eventParticipants.upsert({ eventId: event.id, participantId, role });
    }
    await resolveAndInsertResults([finalResult(fullGame(107, 106))], repositories);
    for (const team of ['team-home', 'team-wrong']) {
      for (const key of ['game_moneyline_win', 'game_spread_margin', 'points-all-game-sp']) {
        assert.equal(await value(key, team), undefined, `${role}: ${team} ${key}`);
      }
    }
    assert.equal(await value('game_total_ou', null), undefined, 'a total settles through the same links');
  }
});

test('WORK-2026121512: a change that arrives while results are held is still recorded', async () => {
  const nba = await storedGame();
  await resolveAndInsertResults([finalResult(fullGame(107, 106))], nba.repositories);
  const contradictory = [...fullGame(107, 106).slice(0, 2), teamScore('ml', 'home', 107), teamScore('ml', 'away', 109), totalScore(216)];
  const held = await resolveAndInsertResults([finalResult(contradictory)], nba.repositories);
  assert.equal(held.eventsWithConflictingScores, 1);
  assert.equal(held.changedResults, 3, 'the total and both moneylines');
  const [nbaRecord, ...others] = await nba.changeRecords();
  assert.equal(others.length, 0);
  assert.equal((nbaRecord!.details as Record<string, unknown>)['heldBecause'], 'conflicting_scores');
  assert.equal(await nba.value('game_total_ou', null), 213, 'the stored result is kept');

  const nhl = await storedGame('NHL');
  await resolveAndInsertResults([finalResult(fullGame(4, 2))], nhl.repositories);
  await resolveAndInsertResults([finalResult([totalScore(5)])], nhl.repositories);
  const [nhlRecord] = await nhl.changeRecords();
  assert.equal((nhlRecord!.details as Record<string, unknown>)['heldBecause'], 'possible_shootout');
  assert.equal(await nhl.value('game_total_ou', null), 6);
});

test('WORK-2026121512: a change is recorded once when its markets vary or the record cannot be closed', async () => {
  const { repositories, changeRecords } = await storedGame();
  await resolveAndInsertResults([finalResult(fullGame(107, 106))], repositories);
  repositories.runs.completeRun = async () => {
    throw new Error('invented outage');
  };
  const changed = fullGame(107, 109);
  const first = await resolveAndInsertResults([finalResult([...changed, totalScore(216)])], repositories);
  assert.equal(first.changedResults, 6, 'over and under count once');
  for (const markets of [changed, changed.slice(0, 2), changed.slice(2)]) {
    await resolveAndInsertResults([finalResult(markets)], repositories);
  }
  assert.equal((await changeRecords()).length, 1);

  // A further change is recorded without repeating the ones already known.
  await resolveAndInsertResults([finalResult([...changed.slice(0, 2), totalScore(217)])], repositories);
  const all = (await changeRecords()).map((run) => run.details as { changes: unknown[]; heldBecause: unknown });
  assert.deepEqual(all.map((details) => details.changes.length).sort(), [1, 6]);
  assert.equal(all.find((details) => details.changes.length === 6)!.heldBecause, null);
});

test('WORK-2026121512: a result from another source is not reported as a changed score', async () => {
  const { repositories, event, changeRecords } = await storedGame();
  const otherSource = { event_id: event.id, source: 'manual', actual_value: 1 } as never;
  repositories.gradeResults.insert = async () => otherSource;
  await resolveAndInsertResults([finalResult([totalScore(213)])], repositories);
  assert.equal((await changeRecords()).length, 0);
});

test('WORK-2026121511: no team or game result is saved unless both links carry the feed ids', async () => {
  const PLAYER = 'SOME_PLAYER_1_NBA';
  const markets: Market[] = [
    ...fullGame(107, 106),
    { ...totalScore(51), baseMarketKey: 'points-all-1q-ou' },
    { ...totalScore(30), providerParticipantId: PLAYER },
  ];
  const feed = (home: string | null, away: string | null) =>
    ({ teams: { home: { teamId: home, displayName: 'H' }, away: { teamId: away, displayName: 'A' } } }) as never;
  const cases: [name: string, held: string | undefined, resolvedEvent: SGOEventResult['resolvedEvent'], metadata: object][] = [
    ['both ids match', undefined, feed(' HOSTS_NBA ', 'VISITORS_NBA'), {}],
    ['only the stored ids are known', undefined, null, TEAM_IDS],
    ['the home id is not in the catalog', 'unknown_team', feed('RENAMED_NBA', 'VISITORS_NBA'), TEAM_IDS],
    ['the away id is not in the catalog', 'unknown_team', feed('HOSTS_NBA', 'RENAMED_NBA'), TEAM_IDS],
    ['the id belongs to a player', 'unknown_team', feed(PLAYER, 'VISITORS_NBA'), TEAM_IDS],
    ['the linked teams are the wrong way round', 'wrong_link', feed('VISITORS_NBA', 'HOSTS_NBA'), TEAM_IDS],
    ['the game carries no ids', 'wrong_link', null, {}],
  ];
  for (const [name, held, resolvedEvent, metadata] of cases) {
    const { repositories, event } = await storedGame();
    const teams = repositories.participants.findByExternalId;
    repositories.participants.findByExternalId = async (id) =>
      id === PLAYER ? ({ id: 'player', participant_type: 'player' } as never) : teams(id);
    repositories.events.findByExternalId = async () => ({ ...event, metadata }) as never;
    const summary = await resolveAndInsertResults([{ ...finalResult(markets), resolvedEvent }], repositories);
    const saved = await repositories.gradeResults.listByEvent(event.id);
    assert.equal(summary.errors, 0, name);
    assert.deepEqual(summary.eventsHeldForTeams.map((game) => game.reason), held ? [held] : [], name);
    assert.equal(saved.filter((row) => row.participant_id === 'player').length, 1, `${name}: the player result is saved`);
    assert.equal(saved.length, held ? 1 : 9, name);
  }
});

test('WORK-2026121511: a held game saves its results once the link is right, and a changed score is still noticed', async () => {
  const { repositories, value, changeRecords } = await storedGame();
  const right = repositories.participants.findByExternalId;
  repositories.participants.findByExternalId = async () => null;
  await resolveAndInsertResults([finalResult(fullGame(107, 106))], repositories);
  assert.equal(await value('game_total_ou', null), undefined);

  repositories.participants.findByExternalId = right;
  await resolveAndInsertResults([finalResult(fullGame(107, 106))], repositories);
  assert.equal(await value('game_total_ou', null), 213);

  repositories.participants.findByExternalId = async () => null;
  await resolveAndInsertResults([finalResult(fullGame(107, 110))], repositories);
  assert.equal(await value('game_total_ou', null), 213, 'the stored result is kept');
  const [record] = await changeRecords();
  assert.equal((record!.details as Record<string, unknown>)['heldBecause'], 'teams_not_confirmed');
});
