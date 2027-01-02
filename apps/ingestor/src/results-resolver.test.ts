import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';
import { runIngestorCycles } from './ingestor-runner.js';
import { FINISHED_GAME_RECHECK_MS, FinishedGameMemory } from './finished-game-memory.js';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import { mapSGOStatus } from './entity-resolver.js';
import {
  SGO_MARKET_KEY_TO_CANONICAL_ID,
  RESULT_SCORE_CHANGED_RUN_TYPE,
  resolveAndInsertResults,
  resolveFullGameTeamScores,
} from './results-resolver.js';
import { fetchSGOResults, type SGOEventResult } from './sgo-fetcher.js';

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
const catalogOf = (home: string, away: string) => async (externalIds: string[]) =>
  Object.entries({ HOSTS_NBA: home, VISITORS_NBA: away })
    .filter(([external_id]) => externalIds.includes(external_id))
    .map(([external_id, id]) => ({ id, external_id, participant_type: 'team' }) as never);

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
    participants: { listByExternalIds: catalogOf('p-home', 'p-away') },
    eventParticipants: { listByEvent: async () => HOME_AWAY_SIDES },
    gradeResults: {
      listByEvent: async () => [],
      insertMany: async (rows: Array<{ eventId: string; marketKey: string }>) => {
        for (const row of rows) {
          inserts.push({ eventId: row.eventId, marketKey: row.marketKey });
        }
        return [];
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
  // Both markets name the same result, so one row is sent. (WORK-2026121527)
  assert.equal(inserts.length, 1);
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
    participants: { listByExternalIds: catalogOf('p-home', 'p-away') },
    eventParticipants: { listByEvent: async () => sides },
    gradeResults: {
      listByEvent: async () => [],
      insertMany: async (
        rows: Array<{
          eventId: string;
          participantId: string | null;
          marketKey: string;
          actualValue: number;
        }>,
      ) => {
        inserts.push(...rows);
        return [];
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
  const players = repositories.participants.listByExternalIds.bind(repositories.participants);
  const teams = catalogOf('team-home', 'team-away');
  repositories.participants.listByExternalIds = async (ids) => [
    ...(await teams(ids)),
    ...(await players(ids)),
  ];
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

test("each team's points are saved with the team, and a team total that disagrees is held", async () => {
  const teamTotal = (side: 'home' | 'away', score: number): Market => ({
    ...teamScore('sp', side, score),
    oddId: `points-${side}-game-ou-over`,
    baseMarketKey: 'points-all-game-ou',
  });
  const right = await storedGame();
  await resolveAndInsertResults(
    [finalResult([...fullGame(107, 106), teamTotal('home', 107), teamTotal('away', 106)])],
    right.repositories,
  );
  assert.equal(await right.value('game_total_ou', 'team-home'), 107);
  assert.equal(await right.value('game_total_ou', 'team-away'), 106);
  assert.equal(await right.value('game_total_ou', null), 213);

  const wrong = await storedGame();
  const summary = await resolveAndInsertResults(
    [finalResult([...fullGame(107, 106), teamTotal('home', 101)])],
    wrong.repositories,
  );
  assert.equal(summary.eventsWithConflictingScores, 1);
  assert.equal(await wrong.value('game_total_ou', 'team-home'), undefined);
});

/** One part of a game as SGO sends it: each team's score under both team bets, and their sum. */
const part = (period: string, home: number, away: number): Market[] =>
  fullGame(home, away).map((market) => ({
    ...market,
    oddId: market.oddId.replace('-game-', `-${period}-`),
    baseMarketKey: market.baseMarketKey.replace('-game-', `-${period}-`),
  }));

test('halves and quarters settle on their own scores', async () => {
  const { repositories, value } = await storedGame();
  await resolveAndInsertResults(
    [finalResult([
      ...fullGame(107, 106),
      ...part('1h', 50, 55), ...part('2h', 57, 51),
      ...part('1q', 25, 25), ...part('4q', 30, 20),
    ])],
    repositories,
  );
  assert.equal(await value('1h_total_points', null), 105);
  assert.equal(await value('1h_spread_margin', 'team-home'), -5);
  assert.equal(await value('1h_spread_margin', 'team-away'), 5);
  assert.equal(await value('1h_moneyline_win', 'team-home'), 0);
  assert.equal(await value('1h_moneyline_win', 'team-away'), 1);
  assert.equal(await value('2h_spread_margin', 'team-home'), 6);
  assert.equal(await value('4q_total_points', null), 50);
  assert.equal(await value('1q_moneyline_win', 'team-home'), 0.5);
  assert.ok(Object.is(await value('1q_spread_margin', 'team-away'), 0));
  assert.equal(await value('2q_total_points', null), undefined, 'a part SGO did not score');
});

test('after overtime the second half and fourth quarter are left for a person', async () => {
  // 100-100 after four quarters, 110-104 after overtime.
  const parts = [...part('1h', 50, 50), ...part('2h', 50, 50), ...part('4q', 25, 25)];
  for (const regulationScore of [{ home: 100, away: 100 }, null]) {
    const { repositories, value } = await storedGame();
    await resolveAndInsertResults(
      [{ ...finalResult([...fullGame(110, 104), ...parts]), regulationScore }],
      repositories,
    );
    assert.equal(await value('1h_total_points', null), 100);
    assert.equal(await value('2h_total_points', null), undefined);
    assert.equal(await value('4q_total_points', null), undefined);
  }
  // Nothing shows whether there was overtime.
  const { repositories, value } = await storedGame();
  await resolveAndInsertResults(
    [finalResult([...fullGame(110, 104), ...part('4q', 25, 25)])],
    repositories,
  );
  assert.equal(await value('4q_total_points', null), undefined);
});

test('a part whose scores are missing or disagree gets no result', async () => {
  const cases: Record<string, Market[]> = {
    'one side only': part('1h', 50, 55).filter((market) => market.providerSide !== 'away'),
    'the total is not the sum': [...part('1h', 50, 55).slice(0, 4), part('1h', 50, 60)[4]!],
    'more than the whole game': part('1h', 120, 55),
  };
  for (const [name, markets] of Object.entries(cases)) {
    const { repositories, value } = await storedGame();
    await resolveAndInsertResults([finalResult([...fullGame(107, 106), ...markets])], repositories);
    assert.equal(await value('game_total_ou', null), 213, name);
    assert.equal(await value('1h_total_points', null), undefined, name);
    assert.equal(await value('1h_spread_margin', 'team-home'), undefined, name);
  }
  const { repositories, value } = await storedGame();
  await resolveAndInsertResults(
    [finalResult([...fullGame(107, 106), teamScore('ml', 'home', 99), ...part('1h', 50, 55)])],
    repositories,
  );
  assert.equal(await value('1h_total_points', null), undefined, 'the whole game is in doubt');
});

test('a stored result is reported as changed when later scores contradict it but cannot be stored', async () => {
  const first = [...fullGame(107, 106), ...part('1h', 50, 55), ...part('2h', 57, 51)];
  const spreadOnly = (period: string, home: number) => ({
    ...teamScore('sp', 'home', home),
    oddId: `points-home-${period}-sp-home`,
    baseMarketKey: `points-all-${period}-sp`,
  });
  const cases: Array<[name: string, later: Market[], expected: Array<[string, string | null, number]>]> = [
    // Only the first half's home spread score moves, from 50 to 56: that would be a win.
    ['half', [...fullGame(107, 106), ...part('1h', 50, 55).filter((m) => m.oddId !== spreadOnly('1h', 0).oddId), spreadOnly('1h', 56), ...part('2h', 57, 51)],
      [['1h_spread_margin', 'team-home', 1], ['1h_moneyline_win', 'team-home', 1], ['1h_total_points', null, 111]]],
    ['whole game', [...fullGame(107, 106), teamScore('ml', 'home', 105), ...part('1h', 50, 55), ...part('2h', 57, 51)],
      [['game_spread_margin', 'team-home', -1], ['game_moneyline_win', 'team-home', 0]]],
  ];
  for (const [name, later, expected] of cases) {
    const { repositories, value, changeRecords } = await storedGame();
    await resolveAndInsertResults([finalResult(first)], repositories);
    assert.equal((await changeRecords()).length, 0);
    const before = await value('1h_spread_margin', 'team-home');
    await resolveAndInsertResults([finalResult(later)], repositories);
    assert.equal(await value('1h_spread_margin', 'team-home'), before, 'the stored result is kept');
    const [record] = await changeRecords();
    const details = record?.details as { heldBecause: string; changes: Array<{ marketKey: string; participantId: string | null; reported: number }> };
    assert.equal(details.heldBecause, 'conflicting_scores', name);
    for (const [marketKey, participantId, reported] of expected) {
      assert.ok(
        details.changes.some((c) => c.marketKey === marketKey && c.participantId === participantId && c.reported === reported),
        `${name}: ${marketKey} ${JSON.stringify(details.changes)}`,
      );
    }
    await resolveAndInsertResults([finalResult(later)], repositories);
    assert.equal((await changeRecords()).length, 1, 'recorded once');
  }
});

test('overtime found later puts a stored second half and fourth quarter in doubt', async () => {
  const parts = [...part('1h', 50, 50), ...part('2h', 50, 46), ...part('4q', 25, 21)];
  const { repositories, value, changeRecords } = await storedGame();
  await resolveAndInsertResults(
    [{ ...finalResult([...fullGame(100, 96), ...parts]), regulationScore: { home: 100, away: 96 } }],
    repositories,
  );
  assert.equal(await value('2h_spread_margin', 'team-home'), 4);
  assert.equal((await changeRecords()).length, 0);

  // The feed corrects the final score, not the parts: overtime went 4-10.
  await resolveAndInsertResults(
    [{ ...finalResult([...fullGame(104, 106), ...parts]), regulationScore: { home: 100, away: 96 } }],
    repositories,
  );
  const [record] = await changeRecords();
  const { changes } = record?.details as { changes: Array<{ marketKey: string; participantId: string | null; reported: number }> };
  const reported = (key: string, team: string | null) =>
    changes.filter((c) => c.marketKey === key && c.participantId === team).map((c) => c.reported).sort((a, b) => a - b);
  assert.deepEqual(reported('2h_spread_margin', 'team-home'), [-2, 4]);
  assert.deepEqual(reported('2h_moneyline_win', 'team-home'), [0, 1]);
  assert.deepEqual(reported('4q_total_points', null), [46, 60]);
  assert.deepEqual(reported('1h_total_points', null), [], 'the first half is not affected');
});

test('baseball: the first half is the first five innings, whichever name SGO uses', async () => {
  for (const name of ['1ix5', '1h']) {
    const { repositories, value } = await storedGame('MLB');
    await resolveAndInsertResults(
      [finalResult([...fullGame(6, 4), ...part(name, 3, 1), ...part('1ix3', 0, 1), ...part('1ix7', 4, 4)])],
      repositories,
    );
    assert.equal(await value('f5_total_points', null), 4, name);
    assert.equal(await value('1h_spread_margin', 'team-home'), 2, name);
    assert.equal(await value('f3_moneyline_win', 'team-away'), 1, name);
    assert.equal(await value('f7_moneyline_win', 'team-away'), 0.5, name);
  }
  const { repositories, value } = await storedGame('MLB');
  await resolveAndInsertResults(
    [finalResult([...fullGame(6, 4), ...part('1ix5', 3, 1), ...part('1h', 3, 2)])],
    repositories,
  );
  assert.equal(await value('f5_total_points', null), undefined, 'the two names disagree');
});

test('hockey: the first period settles even when the final score is unproven', async () => {
  const { repositories, value } = await storedGame('NHL');
  await resolveAndInsertResults([finalResult([...fullGame(4, 3), ...part('1p', 1, 0)])], repositories);
  assert.equal(await value('game_total_ou', null), undefined);
  assert.equal(await value('1p_total_points', null), 1);
  assert.equal(await value('1p_moneyline_win', 'team-home'), 1);
});

test("a pitcher's outs are also saved as innings", async () => {
  const { repositories, value } = await storedGame('MLB');
  const pitcher = await repositories.participants.upsertByExternalId({
    externalId: 'INVENTED_PITCHER',
    displayName: 'Invented Pitcher',
    participantType: 'player',
    sport: 'MLB',
    league: 'MLB',
    metadata: {},
  });
  await resolveAndInsertResults(
    [finalResult([{
      oddId: 'pitching_outs-INVENTED_PITCHER-game-ou-over',
      baseMarketKey: 'pitching_outs-all-game-ou',
      providerParticipantId: 'INVENTED_PITCHER',
      providerSide: null,
      score: 17,
      scoringSupported: true,
    }])],
    repositories,
  );
  assert.equal(await value('player_pitching_outs_ou', pitcher.id), 17);
  assert.equal(await value('player_pitching_innings_ou', pitcher.id), 5.67);
});

test('WORK-2026121512: period scores are never read as full-game scores', () => {
  const period = { ...teamScore('sp', 'home', 67), baseMarketKey: 'points-all-reg-sp' };
  assert.deepEqual(resolveFullGameTeamScores([period, ...fullGame(105, 104)]), {
    status: 'ok',
    home: 105,
    away: 104,
  });
});

/** A finished game as SGO sends it, read by the real fetcher. */
async function fetchedGame(home: number, away: number, reg?: { home?: number; away?: number }) {
  const odd = (oddID: string, score: number) => [oddID, { oddID, scoringSupported: true, score }];
  const points = (value?: number) => (value === undefined ? {} : { points: value });
  const data = [{
    eventID: 'GAME_1',
    leagueID: 'NHL',
    status: { started: true, ended: true, finalized: true },
    results: {
      game: { home: { points: home }, away: { points: away } },
      ...(reg ? { reg: { home: points(reg.home), away: points(reg.away) } } : {}),
    },
    odds: Object.fromEntries([
      odd('points-home-game-ml-home', home), odd('points-away-game-ml-away', away),
      odd('points-home-game-sp-home', home), odd('points-away-game-sp-away', away),
      odd('points-all-game-ou-over', home + away),
    ]),
  }];
  const results = await fetchSGOResults({
    apiKey: 'invented',
    league: 'NHL',
    snapshotAt: '2026-12-16T08:00:00.000Z',
    fetchImpl: async () => new Response(JSON.stringify({ data }), { status: 200 }),
  });
  return results.map((result) => ({ ...result, resolvedEvent: null }));
}

test('NHL: only a game whose official score the feed proves is settled', async () => {
  const cases = [
    ['a 2-2 game with a 2-0 shootout, sent as 4-2', 4, 2, { home: 2, away: 2 }, true],
    ['a 2-2 game with a 2-1 shootout, sent as 4-3', 4, 3, { home: 2, away: 2 }, true],
    ['a 2-2 game whose shootout is left out', 2, 2, { home: 2, away: 2 }, true],
    ['a level game that adds a goal to each team', 3, 3, { home: 2, away: 2 }, true],
    ['a level game whose full score is lower', 1, 2, { home: 2, away: 2 }, true],
    ['half of a level regulation score', 3, 2, { away: 2 }, true],
    ['a late goal in a game that was not level', 4, 2, { home: 3, away: 2 }, true],
    // An overtime goal, or a shootout, which SGO sends as 1-0.
    ['one goal after a level regulation, home', 4, 3, { home: 3, away: 3 }, false],
    ['one goal after a level regulation, away', 2, 3, { home: 2, away: 2 }, false],
    ['one goal after a scoreless regulation', 1, 0, { home: 0, away: 0 }, false],
    ['no regulation score', 4, 2, undefined, true],
    ['half a regulation score', 4, 2, { home: 4 }, true],
    ['a one-goal regulation win', 3, 2, { home: 3, away: 2 }, false],
    ['a two-goal regulation win', 4, 2, { home: 4, away: 2 }, false],
    ['a shutout', 1, 0, { home: 1, away: 0 }, false],
  ] as const;
  for (const [name, home, away, reg, held] of cases) {
    const { repositories, value } = await storedGame('NHL');
    const summary = await resolveAndInsertResults(await fetchedGame(home, away, reg), repositories);
    assert.equal(summary.eventsHeldForShootout, held ? 1 : 0, name);
    assert.equal(await value('game_spread_margin', 'team-home'), held ? undefined : home - away, name);
    assert.equal(await value('game_spread_margin', 'team-away'), held ? undefined : away - home, name);
    assert.equal(await value('game_moneyline_win', 'team-home'), held ? undefined : Number(home > away), name);
    assert.equal(await value('game_moneyline_win', 'team-away'), held ? undefined : Number(away > home), name);
    assert.equal(await value('game_total_ou', null), held ? undefined : home + away, name);
  }
});

test("NHL: SGO's points are saved as goals; other leagues keep points", async () => {
  const points = { ...totalScore(2), oddId: 'points-SKATER-game-ou-over', providerParticipantId: 'SKATER' };
  for (const [sport, savedKey, otherKey] of [
    ['NHL', 'player_goals_ou', 'player_points_ou'],
    ['NBA', 'player_points_ou', 'player_goals_ou'],
  ] as const) {
    const { repositories, value } = await storedGame(sport);
    const skater = await repositories.participants.upsertByExternalId({
      externalId: 'SKATER', displayName: 'Invented Skater', participantType: 'player', sport, league: sport, metadata: {},
    });
    await resolveAndInsertResults([finalResult([points])], repositories);
    assert.equal(await value(savedKey, skater.id), 2, sport);
    assert.equal(await value(otherKey, skater.id), undefined, sport);
  }
});

test('NHL goals: a result already saved, under the old name or the new one, is never changed', async () => {
  const goals = (score: number) =>
    finalResult([{ ...totalScore(score), oddId: 'points-SKATER-game-ou-over', providerParticipantId: 'SKATER' }]);
  const { repositories, event, value } = await storedGame('NHL');
  const skater = await repositories.participants.upsertByExternalId({
    externalId: 'SKATER', displayName: 'Invented Skater', participantType: 'player', sport: 'NHL', league: 'NHL', metadata: {},
  });
  await repositories.gradeResults.insert({
    eventId: event.id, participantId: skater.id, marketKey: 'player_points_ou', actualValue: 1,
    source: 'sgo', sourcedAt: '2026-12-20T23:00:00.000Z',
  });
  const sent: string[] = [];
  const insertMany = repositories.gradeResults.insertMany.bind(repositories.gradeResults);
  repositories.gradeResults.insertMany = async (rows, ...rest) => {
    sent.push(...rows.map((row) => `${row.marketKey}=${row.actualValue}`));
    return insertMany(rows, ...rest);
  };
  await resolveAndInsertResults([goals(2)], repositories);
  await resolveAndInsertResults([goals(3)], repositories);
  assert.deepEqual(sent, ['player_goals_ou=2'], 'one new row, and nothing sent for a saved result');
  assert.equal(await value('player_points_ou', skater.id), 1, 'the row under the old name is unchanged');
  assert.equal(await value('player_goals_ou', skater.id), 2, 'the first saved goals are kept');
});

test('WORK-2026121512: an NHL game without both scores is held', async () => {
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
  assert.equal(held.changedResults, 5, 'the total, both moneylines and both margins');
  const [nbaRecord, ...others] = await nba.changeRecords();
  assert.equal(others.length, 0);
  assert.equal((nbaRecord!.details as Record<string, unknown>)['heldBecause'], 'conflicting_scores');
  assert.equal(await nba.value('game_total_ou', null), 213, 'the stored result is kept');

  const nhl = await storedGame('NHL');
  await resolveAndInsertResults(
    [{ ...finalResult(fullGame(4, 2)), regulationScore: { home: 4, away: 2 } }],
    nhl.repositories,
  );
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

/** The game total's reported values, oldest record first. */
async function reportedTotals(changeRecords: () => Promise<{ details: unknown }[]>) {
  return (await changeRecords()).reverse().map((run) =>
    (run.details as { changes: { marketKey: string; reported: number }[] }).changes
      .filter((change) => change.marketKey === 'game_total_ou')
      .map((change) => change.reported),
  );
}

/** A stored 213-point game, polled again at a minute counted from then. */
async function pollableTotal(t: TestContext) {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-21T04:00:00.000Z') });
  t.after(() => mock.timers.reset());
  const game = await storedGame();
  const start = Date.now();
  const poll = (minute: number, ...totals: number[]) => {
    mock.timers.setTime(start + minute * 60_000);
    return resolveAndInsertResults([finalResult(totals.map(totalScore))], game.repositories);
  };
  await poll(0, 213);
  return { ...game, poll, totals: () => reportedTotals(game.changeRecords) };
}

test('WORK-2026122613: a score that goes back to the stored value is recorded once', async (t) => {
  const { poll, totals, value } = await pollableTotal(t);
  await poll(6, 213);
  assert.deepEqual(await totals(), [], 'the stored value alone is not a change');
  await poll(12, 216);
  const back = await poll(80, 213);
  assert.deepEqual([back.scoreChangeRecords, back.changedResults], [1, 0]);
  await poll(86, 213);
  await poll(500, 213);
  assert.deepEqual(await totals(), [[216], [213]]);
  assert.equal(await value('game_total_ou', null), 213, 'the stored result is kept');
});

test('WORK-2026122613: a value reported before is recorded again after another one', async (t) => {
  const { poll, totals } = await pollableTotal(t);
  await poll(6, 216);
  await poll(12, 218);
  await poll(18, 216);
  assert.deepEqual(await totals(), [[216], [218]], 'a repeat waits an hour');
  await poll(80, 216);
  await poll(150, 216);
  await poll(220, 213);
  await poll(290, 216);
  assert.deepEqual(await totals(), [[216], [218], [216], [213], [216]]);
});

test('WORK-2026122613: a feed that keeps switching adds at most one record an hour, and a new value none too late', async (t) => {
  const { poll, totals } = await pollableTotal(t);
  await poll(6, 216);
  for (let minute = 12; minute <= 60; minute += 6) await poll(minute, minute % 12 ? 216 : 213);
  assert.deepEqual(await totals(), [[216]]);
  await poll(62, 220);
  assert.deepEqual(await totals(), [[216], [220]], 'a value never seen is not held up');
  await poll(121, 213);
  assert.equal((await totals()).length, 2);
  await poll(122, 213);
  assert.deepEqual(await totals(), [[216], [220], [213]], 'the wait only delays it');
});

test('WORK-2026122613: two values reported at once are one change, and another game is not affected', async (t) => {
  const { repositories, poll, totals } = await pollableTotal(t);
  await poll(6, 213, 216);
  await poll(80, 213, 216);
  await poll(160, 216, 213);
  assert.deepEqual(await totals(), [[213, 216]]);
  await poll(230, 220);
  await poll(300, 220);

  const other = await repositories.events.upsertByExternalId({
    externalId: 'GAME_2', sportId: 'NBA', eventName: 'Visitors vs. Hosts', eventDate: '2026-12-20',
    status: 'completed', metadata: TEAM_IDS,
  });
  for (const role of ['home', 'away'] as const) {
    await repositories.eventParticipants.upsert({ eventId: other.id, participantId: `team-${role}`, role });
  }
  const second = { ...finalResult([totalScore(213)]), providerEventId: 'GAME_2' };
  await resolveAndInsertResults([second], repositories);
  await resolveAndInsertResults([second], repositories);
  assert.equal((await totals()).length, 2);
});

test('WORK-2026122613: a result another writer saved first is compared with its value', async () => {
  const { repositories, event, changeRecords } = await storedGame();
  repositories.gradeResults.insertMany = async () => [
    { event_id: event.id, participant_id: null, market_key: 'game_total_ou', source: 'sgo', actual_value: 216 } as never,
  ];
  await resolveAndInsertResults([finalResult([totalScore(213)])], repositories);
  assert.deepEqual(await reportedTotals(changeRecords), [[213]]);
});

test('WORK-2026122613: a feed that settles on one of two values is recorded', async (t) => {
  for (const settled of [213, 216]) {
    await t.test(`on ${settled}`, async (t) => {
      const { poll, totals } = await pollableTotal(t);
      await poll(6, 213, 216);
      await poll(12, settled);
      assert.deepEqual(await totals(), [[213, 216]], 'a repeated value waits an hour');
      await poll(80, settled);
      await poll(160, settled);
      assert.deepEqual(await totals(), [[213, 216], [settled]]);
      await poll(230, 213, 216);
      await poll(300, 216, 213);
      assert.deepEqual(await totals(), [[213, 216], [settled], [213, 216]]);
    });
  }
});

test('WORK-2026122613: without a run store only a real change warns', async () => {
  const { repositories } = await storedGame();
  const { runs: _runs, ...withoutRuns } = repositories;
  const warnings: string[] = [];
  const logger = { info() {}, warn: (message: string) => warnings.push(message) };
  for (const total of [213, 213, 216]) {
    await resolveAndInsertResults([finalResult([totalScore(total)])], withoutRuns, logger as never);
  }
  assert.equal(warnings.filter((line) => line.includes('no run store')).length, 1);
});

test('WORK-2026121512: a result from another source is not reported as a changed score', async () => {
  const { repositories, event, changeRecords } = await storedGame();
  const otherSource = {
    event_id: event.id,
    participant_id: null,
    market_key: 'game_total_ou',
    source: 'manual',
    actual_value: 1,
  } as never;
  repositories.gradeResults.insertMany = async () => [otherSource];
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
    const teams = repositories.participants.listByExternalIds;
    repositories.participants.listByExternalIds = async (ids) => [
      ...(await teams(ids)),
      ...(ids.includes(PLAYER)
        ? [{ id: 'player', external_id: PLAYER, participant_type: 'player' } as never]
        : []),
    ];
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
  const right = repositories.participants.listByExternalIds;
  repositories.participants.listByExternalIds = async () => [];
  await resolveAndInsertResults([finalResult(fullGame(107, 106))], repositories);
  assert.equal(await value('game_total_ou', null), undefined);

  repositories.participants.listByExternalIds = right;
  await resolveAndInsertResults([finalResult(fullGame(107, 106))], repositories);
  assert.equal(await value('game_total_ou', null), 213);

  repositories.participants.listByExternalIds = async () => [];
  await resolveAndInsertResults([finalResult(fullGame(107, 110))], repositories);
  assert.equal(await value('game_total_ou', null), 213, 'the stored result is kept');
  const [record] = await changeRecords();
  assert.equal((record!.details as Record<string, unknown>)['heldBecause'], 'teams_not_confirmed');
});

// ---------------------------------------------------------------------------
// WORK-2026121527: results are saved a game at a time, and a stored game is skipped
// ---------------------------------------------------------------------------

const playerScore = (playerId: string, score: number): Market => ({
  oddId: `points-${playerId}-game-ou-over`,
  baseMarketKey: 'points-all-game-ou',
  providerParticipantId: playerId,
  providerSide: null,
  score,
  scoringSupported: true,
});

/** A stored game whose player exists only once `resolveEntities` has run. */
async function pollableGame(finishedGames?: FinishedGameMemory) {
  const game = await storedGame();
  const { repositories } = game;
  const writes: number[] = [];
  const insertMany = repositories.gradeResults.insertMany.bind(repositories.gradeResults);
  repositories.gradeResults.insertMany = async (rows) => {
    writes.push(rows.length);
    return insertMany(rows);
  };
  let entityRuns = 0;
  const poll = (markets: Market[], status = {}) =>
    resolveAndInsertResults(
      [
        {
          ...finalResult(markets, status),
          resolvedEvent: {
            providerEventId: 'GAME_1',
            teams: { home: null, away: null },
            players: [],
          } as unknown as SGOEventResult['resolvedEvent'],
        },
      ],
      repositories,
      undefined,
      {
        finishedGames,
        resolveEntities: async () => {
          entityRuns += 1;
          await repositories.participants.upsertByExternalId({
            externalId: 'PLAYER_1',
            displayName: 'Player One',
            participantType: 'player',
            metadata: {},
          });
        },
      },
    );
  return { ...game, writes, poll, entityRuns: () => entityRuns };
}

test('WORK-2026121527: a game already stored in full is skipped, and one request saves a new one', async () => {
  const game = await pollableGame();
  const markets = [...fullGame(107, 106), playerScore('PLAYER_1', 31)];

  const first = await game.poll(markets);
  assert.equal(game.entityRuns(), 1);
  assert.deepEqual(game.writes, [8], 'every result of the game in one request');
  assert.equal(first.newResults, 8);
  assert.equal(first.gamesAlreadyStored, 0);

  const second = await game.poll(markets);
  assert.equal(second.gamesAlreadyStored, 1);
  assert.equal(second.newResults, 0);
  assert.equal(second.insertedResults, first.insertedResults, 'still counted as processed');
  assert.equal(game.entityRuns(), 1, 'teams and players are not written again');
  assert.deepEqual(game.writes, [8], 'nothing is written again');
});

test('WORK-2026121527: a partly saved game is finished, not skipped', async () => {
  const game = await pollableGame();
  await game.poll(fullGame(107, 106));
  const finished = await game.poll([...fullGame(107, 106), playerScore('PLAYER_1', 31)]);
  assert.equal(finished.gamesAlreadyStored, 0);
  assert.equal(finished.newResults, 1);
  assert.deepEqual(game.writes, [7, 1], 'only the missing result is written');

  const lostMargin = await storedGame();
  await lostMargin.repositories.gradeResults.insert({
    eventId: lostMargin.event.id,
    participantId: null,
    marketKey: 'game_total_ou',
    actualValue: 213,
    source: 'sgo',
    sourcedAt: '2026-12-20T00:00:00.000Z',
  });
  await resolveAndInsertResults([finalResult(fullGame(107, 106))], lostMargin.repositories);
  assert.equal(await lostMargin.value('game_spread_margin', 'team-home'), 1);
});

test('WORK-2026121527: a corrected score on a fully stored game is still recorded once', async () => {
  const game = await pollableGame();
  await game.poll([...fullGame(107, 106), playerScore('PLAYER_1', 31)]);
  const corrected = [...fullGame(107, 106), playerScore('PLAYER_1', 33)];
  const noticed = await game.poll(corrected);
  await game.poll(corrected);

  assert.equal(noticed.changedResults, 1);
  const records = await game.changeRecords();
  assert.equal(records.length, 1);
  const details = records[0]!.details as { changes: Array<{ stored: number; reported: number }> };
  assert.equal(details.changes[0]!.stored, 31);
  assert.equal(details.changes[0]!.reported, 33);
});

test('WORK-2026121527: an unknown player, an unfinished row or a cancelled game is never skipped', async () => {
  const game = await pollableGame();
  await game.poll(fullGame(107, 106));
  await game.poll([...fullGame(107, 106), playerScore('NEVER_LISTED', 5)]);
  await game.poll([...fullGame(107, 106), playerScore('NEVER_LISTED', 5)]);
  assert.equal(game.entityRuns(), 3);
  await game.poll(fullGame(107, 106), { cancelled: true });
  assert.equal(game.entityRuns(), 4, 'the cancelled status must still reach the event');
});

test('WORK-2026121527: a failure to store a game\'s teams fails the cycle', async () => {
  const { repositories } = await storedGame();
  await assert.rejects(
    resolveAndInsertResults(
      [{ ...finalResult(fullGame(1, 0)), resolvedEvent: {} as SGOEventResult['resolvedEvent'] }],
      repositories,
      undefined,
      { resolveEntities: () => Promise.reject(new Error('invented outage')) },
    ),
    /invented outage/,
  );
});

test('WORK-2026121527: a refused result is reported, and costs neither the other results nor the score change', async () => {
  const { repositories, event, value, changeRecords } = await storedGame();
  await resolveAndInsertResults([finalResult(fullGame(107, 106))], repositories);
  const storedBefore = (await repositories.gradeResults.listByEvent(event.id)).length;

  const insertMany = repositories.gradeResults.insertMany.bind(repositories.gradeResults);
  repositories.gradeResults.insertMany = async (rows, onRefused) => {
    assert.equal(rows.length, 2);
    onRefused!(rows[0]!, 'invented refusal');
    return insertMany(rows.slice(1));
  };
  const warnings: string[] = [];
  const quarterTotal = (quarter: string, score: number): Market => ({
    ...totalScore(score),
    baseMarketKey: `points-all-${quarter}-ou`,
  });
  const markets = [...fullGame(107, 109), quarterTotal('1q', 51), quarterTotal('2q', 52)];
  const summary = await resolveAndInsertResults([finalResult(markets)], repositories, {
    warn: (message?: unknown) => warnings.push(String(message)),
    info: () => {},
  });
  assert.equal(summary.errors, 1);
  assert.equal(summary.newResults, 1);
  assert.equal(summary.insertedResults, storedBefore + 1, 'every result but the refused one');
  assert.equal((await repositories.gradeResults.listByEvent(event.id)).length, storedBefore + 1);
  assert.equal(warnings.filter((warning) => warning.includes('invented refusal')).length, 1);
  assert.equal(await value('game_total_ou', null), 213, 'the stored result is kept');
  assert.equal((await changeRecords()).length, 1, 'the changed score is recorded');
});

test('WORK-2026121527: a timed-out cycle stops before the next game', async () => {
  const { repositories } = await storedGame();
  const controller = new AbortController();
  let saved = 0;
  repositories.gradeResults.insertMany = async () => {
    saved += 1;
    controller.abort(new Error('timed out'));
    return [];
  };
  await assert.rejects(
    resolveAndInsertResults(
      [finalResult(fullGame(107, 106)), finalResult(fullGame(107, 106))],
      repositories,
      undefined,
      { signal: controller.signal },
    ),
    /timed out/,
  );
  assert.equal(saved, 1);
});

test('WORK-2026121527: a game held for its teams is never skipped, and saves once the link is right', async () => {
  const game = await pollableGame();
  const right = game.repositories.participants.listByExternalIds;
  game.repositories.participants.listByExternalIds = async () => [];
  for (const run of [1, 2]) {
    const held = await game.poll(fullGame(107, 106));
    assert.equal(held.eventsHeldForTeams.length, 1);
    assert.equal(held.gamesAlreadyStored, 0);
    assert.deepEqual(held.alreadyStoredTeamIds, []);
    assert.equal(game.entityRuns(), run, 'its teams are linked again on every poll');
  }
  assert.deepEqual(game.writes, []);

  game.repositories.participants.listByExternalIds = right;
  assert.equal((await game.poll(fullGame(107, 106))).newResults, 7);

  const stored = await game.poll(fullGame(107, 106));
  assert.equal(stored.gamesAlreadyStored, 1);
  assert.deepEqual(stored.alreadyStoredTeamIds, ['HOSTS_NBA', 'VISITORS_NBA']);

  game.repositories.participants.listByExternalIds = async () => [];
  const broken = await game.poll(fullGame(107, 106));
  assert.equal(broken.gamesAlreadyStored, 0, 'a stored game whose link breaks is looked at again');
  assert.equal(broken.eventsHeldForTeams.length, 1);
});

/** Counts every read of the stored game, so a skipped poll shows as no read at all. */
function countGameReads(repositories: Awaited<ReturnType<typeof storedGame>>['repositories']) {
  let reads = 0;
  const find = repositories.events.findByExternalId.bind(repositories.events);
  repositories.events.findByExternalId = async (id) => {
    reads += 1;
    return find(id);
  };
  return () => reads;
}

test('a stored game is not read again until the feed changes it, and its corrected score is recorded', async () => {
  const game = await pollableGame(new FinishedGameMemory());
  const markets = [...fullGame(107, 106), playerScore('PLAYER_1', 31)];
  await game.poll(markets);
  const stored = await game.poll(markets);
  assert.equal(stored.gamesAlreadyStored, 1);

  const reads = countGameReads(game.repositories);
  const skipped = await game.poll(markets);
  assert.equal(reads(), 0);
  assert.equal(skipped.gamesUnchanged, 1);
  assert.equal(skipped.completedEvents, stored.completedEvents);
  assert.equal(skipped.insertedResults, stored.insertedResults);
  assert.equal(skipped.skippedResults, stored.skippedResults);
  assert.deepEqual(skipped.alreadyStoredTeamIds, stored.alreadyStoredTeamIds);

  const correctedTeam = [...fullGame(107, 109), playerScore('PLAYER_1', 31)];
  const noticed = await game.poll(correctedTeam);
  assert.equal(noticed.gamesUnchanged, 0);
  assert.ok(noticed.changedResults > 0);
  assert.equal((await game.changeRecords()).length, 1);
  const repeated = await game.poll(correctedTeam);
  assert.equal(repeated.gamesUnchanged, 0, 'a game that differs from what is stored is never skipped');
});

test('a corrected stat on a remembered game is recorded, and so is the score going back', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2027-01-02T20:00:00.000Z') });
  const game = await pollableGame(new FinishedGameMemory());
  const first = [...fullGame(107, 106), playerScore('PLAYER_1', 31)];
  const corrected = [...fullGame(107, 106), playerScore('PLAYER_1', 33)];
  for (let poll = 0; poll < 3; poll += 1) await game.poll(first);
  await game.poll(corrected);
  assert.equal((await game.changeRecords()).length, 1);

  // Going back within the hour is recorded later, so the game must not be skipped until then.
  assert.equal((await game.poll(first)).gamesUnchanged, 0);
  t.mock.timers.tick(61 * 60 * 1000);
  assert.equal((await game.poll(first)).gamesUnchanged, 0);
  assert.equal((await game.changeRecords()).length, 2);
  await game.poll(first);
  assert.equal((await game.poll(first)).gamesUnchanged, 1);
});

test('a game whose teams are not in the catalog is not read every poll, and saves once they are', async () => {
  let now = 0;
  const game = await pollableGame(new FinishedGameMemory(() => now));
  const right = game.repositories.participants.listByExternalIds;
  game.repositories.participants.listByExternalIds = async () => [];
  const held = await game.poll(fullGame(107, 106));
  const reads = countGameReads(game.repositories);
  const skipped = await game.poll(fullGame(107, 106));
  assert.equal(reads(), 0);
  assert.equal(game.entityRuns(), 1);
  assert.equal(skipped.skippedResults, held.skippedResults);
  assert.deepEqual(skipped.alreadyStoredTeamIds, [], 'its teams are not reported as known');

  game.repositories.participants.listByExternalIds = right;
  now = 2 * FINISHED_GAME_RECHECK_MS;
  assert.equal((await game.poll(fullGame(107, 106))).newResults, 7);
});

test('the runner remembers finished games from one poll to the next', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  const score = (side: 'home' | 'away', value: number) => ({
    [`points-${side}-game-ml-${side}`]: {
      oddID: `points-${side}-game-ml-${side}`,
      statID: 'points',
      statEntityID: side,
      periodID: 'game',
      betTypeID: 'ml',
      sideID: side,
      score: value,
      scoringSupported: true,
    },
  });
  const final = (home: number) => ({
    eventID: 'FINAL_1',
    leagueID: 'NCAAB',
    sportID: 'BASKETBALL',
    status: { startsAt: '2027-01-02T01:00:00.000Z', started: true, ended: true, finalized: true },
    teams: {
      home: { teamID: 'SMALL_SCHOOL_NCAAB', names: { long: 'Small School' } },
      away: { teamID: 'OTHER_SCHOOL_NCAAB', names: { long: 'Other School' } },
    },
    odds: { ...score('home', home), ...score('away', 60) },
  });
  let clock = Date.parse('2027-01-02T20:00:00.000Z');
  let poll = 0;
  await runIngestorCycles({
    repositories,
    leagues: ['NCAAB'],
    apiKey: 'test-key',
    maxCycles: 4,
    pollIntervalMs: 1,
    now: () => clock,
    sleep: async () => {
      clock += 7 * 60 * 1000;
      poll += 1;
    },
    logger: { warn() {}, info() {} },
    fetchImpl: async (input) =>
      Response.json({
        data: new URL(String(input)).searchParams.get('finalized') === 'true' ? [final(poll < 3 ? 70 : 71)] : [],
      }),
  });
  const runs = (await repositories.runs.listByType('ingestor.cycle', 10))
    .map((run) => run.details as Record<string, unknown>)
    .filter((details) => !details['resultsOnly']);
  assert.deepEqual(runs.map((details) => details['resultsGamesUnchanged']).reverse(), [0, 1, 1, 0]);
  assert.deepEqual(runs.map((details) => details['resultsEventsCount']), [1, 1, 1, 1]);
});

test('an unknown player, a cancelled game or a failed save is never remembered', async () => {
  const game = await pollableGame(new FinishedGameMemory());
  for (let poll = 1; poll <= 3; poll += 1) {
    await game.poll([...fullGame(107, 106), playerScore('NEVER_LISTED', 5)]);
    assert.equal(game.entityRuns(), poll);
  }
  for (let poll = 4; poll <= 5; poll += 1) {
    await game.poll(fullGame(107, 106), { cancelled: true });
    assert.equal(game.entityRuns(), poll);
  }

  const failing = await pollableGame(new FinishedGameMemory());
  const insertMany = failing.repositories.gradeResults.insertMany;
  failing.repositories.gradeResults.insertMany = () => Promise.reject(new Error('invented outage'));
  assert.equal((await failing.poll(fullGame(107, 106))).errors, 1);
  failing.repositories.gradeResults.insertMany = insertMany;
  assert.equal((await failing.poll(fullGame(107, 106))).newResults, 7);
});

// ---------------------------------------------------------------------------
// WORK-2026122514: a player who sat out has no result, only a mark that voids the bet
// ---------------------------------------------------------------------------

/** An invented NBA game whose player points add up to 100-90, read by the real fetcher. */
async function boxScoreGame(input: {
  league?: string;
  box?: Record<string, Record<string, number>>;
  /** The bench player's scored prop. `null` is a prop SGO sent without a score. */
  score?: number | null;
  benchTeam?: string | null;
  homeScore?: number;
} = {}) {
  const row = (points: number) => ({ points, secondsPlayed: 1800 });
  const box = {
    ...Object.fromEntries(
      (['HOSTS', 'VISITORS'] as const).flatMap((team) =>
        [1, 2, 3, 4, 5].map((n) => [`${team}_${n}_NBA`, row(team === 'HOSTS' ? 20 : 18)]),
      ),
    ),
    ...input.box,
  };
  const home = input.homeScore ?? 100;
  const odd = (oddID: string, score: number | null, extra = {}) =>
    [oddID, { oddID, scoringSupported: true, ...(score === null ? {} : { score }), ...extra }];
  const player = (id: string, teamID: string | null) => [id, { playerID: id, name: id, ...(teamID ? { teamID } : {}) }];
  const data = [{
    eventID: 'GAME_1',
    leagueID: input.league ?? 'NBA',
    status: { started: true, ended: true, finalized: true },
    teams: { home: { teamID: 'HOSTS_NBA', names: { long: 'Hosts' } }, away: { teamID: 'VISITORS_NBA', names: { long: 'Visitors' } } },
    players: Object.fromEntries([
      ...[1, 2, 3, 4, 5].flatMap((n) => [player(`HOSTS_${n}_NBA`, 'HOSTS_NBA'), player(`VISITORS_${n}_NBA`, 'VISITORS_NBA')]),
      player('BENCH_1_NBA', input.benchTeam === undefined ? 'HOSTS_NBA' : input.benchTeam),
    ]),
    results: { game: { home: { points: home }, away: { points: 90 }, ...box } },
    odds: Object.fromEntries([
      odd('points-home-game-sp-home', home), odd('points-away-game-sp-away', 90),
      odd('points-BENCH_1_NBA-game-ou-over', input.score === undefined ? 0 : input.score, { statEntityID: 'BENCH_1_NBA', playerID: 'BENCH_1_NBA' }),
      odd('rebounds-BENCH_1_NBA-game-ou-over', input.score === null ? null : 0, { statEntityID: 'BENCH_1_NBA', playerID: 'BENCH_1_NBA' }),
    ]),
  }];
  const results = await fetchSGOResults({
    apiKey: 'invented', league: input.league ?? 'NBA', snapshotAt: '2026-12-21T08:00:00.000Z',
    fetchImpl: async () => new Response(JSON.stringify({ data }), { status: 200 }),
  });
  assert.equal(results.length, 1);
  return results;
}

async function storedBench(league = 'NBA') {
  const game = await storedGame(league);
  const bench = await game.repositories.participants.upsertByExternalId({
    externalId: 'BENCH_1_NBA', displayName: 'Bench Player', participantType: 'player', sport: league, league, metadata: {},
  });
  return { ...game, benchValue: (key: string) => game.value(key, bench.id) };
}

test('WORK-2026122514: a player left out of a complete NBA box score is marked, not given zeros', async () => {
  for (const [name, box] of [
    ['no row at all', undefined],
    ['a row of zeros', { BENCH_1_NBA: { points: 0, secondsPlayed: 0 } }],
  ] as const) {
    const { repositories, benchValue } = await storedBench();
    const summary = await resolveAndInsertResults(await boxScoreGame(box ? { box } : {}), repositories);
    assert.equal(summary.errors, 0, name);
    assert.equal(summary.playersSatOut, 1, name);
    assert.equal(await benchValue('player_did_not_play'), 1, name);
    assert.equal(await benchValue('player_points_ou'), undefined, name);
    assert.equal(await benchValue('player_rebounds_ou'), undefined, name);
  }
});

// WORK-2026122708: since November 2026 SGO sends no score, instead of 0, for a player who did
// not play, and `played: 1` for one who did (its stats page, read 2026-12-27).
test('WORK-2026122708: a player SGO sent no score for is marked when a complete box score leaves them out', async () => {
  const { repositories, benchValue } = await storedBench();
  const summary = await resolveAndInsertResults(await boxScoreGame({ score: null }), repositories);
  assert.equal(summary.errors, 0);
  assert.equal(summary.playersSatOut, 1);
  assert.equal(await benchValue('player_did_not_play'), 1);
  assert.equal(await benchValue('player_points_ou'), undefined);
  const again = await resolveAndInsertResults(await boxScoreGame({ score: null }), repositories);
  assert.equal(again.newResults, 0);
});

test('WORK-2026122708: a missing score alone never marks a player as sitting out', async () => {
  for (const [name, input] of [
    ['they played', { box: { BENCH_1_NBA: { played: 1, secondsPlayed: 300 } } }],
    ['they played, with no other stat', { box: { BENCH_1_NBA: { played: 1 } } }],
    ['the box score is not complete', { homeScore: 108 }],
    ['the player has no team', { benchTeam: null }],
    ['another league', { league: 'NHL' }],
  ] as const) {
    const { repositories, benchValue } = await storedBench('league' in input ? input.league : 'NBA');
    const summary = await resolveAndInsertResults(await boxScoreGame({ ...input, score: null }), repositories);
    assert.equal(summary.playersSatOut, 0, name);
    for (const key of ['player_did_not_play', 'player_points_ou', 'player_rebounds_ou']) {
      assert.equal(await benchValue(key), undefined, `${name}: ${key}`);
    }
  }
});

test('WORK-2026122708: a marked player who later shows as playing is reported, with no score sent either time', async () => {
  const { repositories, changeRecords } = await storedBench();
  await resolveAndInsertResults(await boxScoreGame({ score: null }), repositories);
  await resolveAndInsertResults(
    await boxScoreGame({ score: null, box: { BENCH_1_NBA: { played: 1, secondsPlayed: 300 } } }), repositories,
  );
  const [record] = await changeRecords();
  assert.deepEqual(
    (record!.details as { changes: Array<Record<string, unknown>> }).changes.map((c) => [c.marketKey, c.stored, c.reported]),
    [['player_did_not_play', 1, 0]],
  );
});

test('a marked player who later shows as playing is reported when their props are gone', async () => {
  const { repositories, changeRecords } = await storedBench();
  await resolveAndInsertResults(await boxScoreGame({ score: null }), repositories);
  const [later] = await boxScoreGame({ score: null, box: { BENCH_1_NBA: { played: 1, secondsPlayed: 300 } } });
  assert.ok(later!.unscoredPlayerIds?.includes('BENCH_1_NBA'));
  const withoutProps = {
    ...later!,
    unscoredPlayerIds: [],
    scoredMarkets: later!.scoredMarkets.filter((market) => market.providerParticipantId !== 'BENCH_1_NBA'),
  };
  await resolveAndInsertResults([withoutProps], repositories);
  const [record] = await changeRecords();
  assert.deepEqual(
    (record?.details as { changes: Array<Record<string, unknown>> } | undefined)?.changes.map((c) => [c.marketKey, c.stored, c.reported]),
    [['player_did_not_play', 1, 0]],
  );
});

test('a marked player is reported on any later sign that they played, not only a clock', async () => {
  for (const [name, input] of [
    ['only a played flag', { score: null, box: { BENCH_1_NBA: { played: 1 } } }],
    ['only another stat', { score: null, box: { BENCH_1_NBA: { rebounds: 2 } } }],
    ['only a score', { score: 7 }],
  ] as const) {
    const { repositories, changeRecords } = await storedBench();
    await resolveAndInsertResults(await boxScoreGame({ score: null }), repositories);
    await resolveAndInsertResults(await boxScoreGame(input), repositories);
    const [record] = await changeRecords();
    assert.deepEqual(
      (record?.details as { changes: Array<Record<string, unknown>> } | undefined)?.changes.map((c) => [c.marketKey, c.stored, c.reported]),
      [['player_did_not_play', 1, 0]],
      name,
    );
  }
});

test('WORK-2026122514: a player who played and scored nothing keeps real zeros', async () => {
  const { repositories, benchValue } = await storedBench();
  const summary = await resolveAndInsertResults(
    await boxScoreGame({ box: { BENCH_1_NBA: { points: 0, secondsPlayed: 40 } } }),
    repositories,
  );
  assert.equal(summary.playersSatOut, 0);
  assert.equal(await benchValue('player_points_ou'), 0);
  assert.equal(await benchValue('player_rebounds_ou'), 0);
  assert.equal(await benchValue('player_did_not_play'), undefined);
});

test('WORK-2026122514: without a complete box score a zero is neither stored nor voided', async () => {
  for (const [name, input] of [
    ['points are missing from the box score', { homeScore: 108 }],
    ['the player belongs to neither team', { benchTeam: 'OTHERS_NBA' }],
    ['the player has no team', { benchTeam: null }],
    ['another league', { league: 'NHL' }],
  ] as const) {
    const { repositories, benchValue } = await storedBench('league' in input ? input.league : 'NBA');
    const summary = await resolveAndInsertResults(await boxScoreGame(input), repositories);
    assert.equal(summary.playersSatOut, 0, name);
    assert.equal(summary.unprovenZeros, 2, name);
    for (const key of ['player_did_not_play', 'player_points_ou', 'player_goals_ou', 'player_rebounds_ou']) {
      assert.equal(await benchValue(key), undefined, `${name}: ${key}`);
    }
  }
});

test('WORK-2026122514: a score for a player missing from the box score is stored and marks nothing', async () => {
  const { repositories, benchValue } = await storedBench();
  await resolveAndInsertResults(await boxScoreGame({ score: 7 }), repositories);
  assert.equal(await benchValue('player_points_ou'), 7);
  assert.equal(await benchValue('player_did_not_play'), undefined);
});

test('WORK-2026122514: a player marked as sitting out who later shows as playing is reported once', async () => {
  const { repositories, benchValue, changeRecords } = await storedBench();
  await resolveAndInsertResults(await boxScoreGame(), repositories);
  const played = await boxScoreGame({ box: { BENCH_1_NBA: { points: 0, secondsPlayed: 300 } } });
  await resolveAndInsertResults(played, repositories);
  await resolveAndInsertResults(played, repositories);
  const records = await changeRecords();
  assert.equal(records.length, 1);
  assert.deepEqual(
    (records[0]!.details as { changes: Array<Record<string, unknown>> }).changes.map(
      ({ marketKey, stored, reported }) => [marketKey, stored, reported],
    ),
    [['player_did_not_play', 1, 0]],
  );
  assert.equal(await benchValue('player_did_not_play'), 1, 'the stored mark is kept');
});
