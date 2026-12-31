/**
 * WORK-2026121528's storage half against a real database: skipped prices are copied to history.
 * Then WORK-2026121527's: one duplicate or refused result does not cost the rest.
 * Last, WORK-2026122402's: a game import keeps what other writers stored about a player.
 *
 * Runs only in the live suite list: on CI's disposable database, and on staging after a merge.
 * It refuses any other database, and calls no provider. Every row is its own and is deleted.
 *
 * - A day without a partition. Old days are dropped, and Postgres then refuses the whole write.
 *   A price from 2015 gets the same answer, so the test doesn't have to drop anything.
 * - Any other refusal. One game's write is sent with the public key, which may not write here.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createDatabaseIngestorRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
} from '@unit-talk/db';
import { resolveSgoEntities } from './entity-resolver.js';
import { HISTORY_STATE_KEY, OddsHistorySchedule } from './odds-history-schedule.js';

const run = process.env['CI_FIXTURE_RUN_ID'];
const skip = run ? false : 'runs only in the live suite list, which sets CI_FIXTURE_RUN_ID';

// The first seconds of today (UTC): in the past, and always in one daily partition.
const midnight = new Date().setUTCHours(0, 0, 0, 0);
const at = (second: number) => new Date(midnight + second * 1000).toISOString();
const GONE = '2015-01-01T12:00:00.000Z';
const SEEN = at(1);
const LAST_POLL = at(2);
const NOW = at(3);
const START = at(3 + 3600);

test('real database: skipped prices are copied, except from days that are gone, and a refused copy is tried again', { skip, timeout: 120_000 }, async (t) => {
  const environment = loadEnvironment();
  assert.ok(isApprovedLiveProofTarget(environment.SUPABASE_URL ?? '', process.env), 'refusing any target other than approved staging or an opted-in disposable database');
  const publicKey = environment.SUPABASE_ANON_KEY;
  assert.ok(publicKey);

  // While `refusedGame` is set, the database gets that game's history writes with the public key.
  const realFetch = globalThis.fetch;
  let refusedGame: string | null = null;
  const refusals: number[] = [];
  globalThis.fetch = async (input, init) => {
    const swap = refusedGame !== null && init?.method === 'POST' &&
      new URL(String(input)).pathname.endsWith('/provider_offer_history') && String(init.body).includes(refusedGame);
    if (!swap) return realFetch(input, init);
    const headers = new Headers(init.headers);
    headers.set('apikey', publicKey);
    headers.set('authorization', `Bearer ${publicKey}`);
    const response = await realFetch(input, { ...init, headers });
    refusals.push(response.status);
    return response;
  };

  const connection = createServiceRoleDatabaseConnectionConfig(environment);
  const client = createDatabaseClientFromConnection(connection);
  const repository = createDatabaseIngestorRepositoryBundle(connection).providerOffers;
  const league = `work1528-${run}-${randomUUID().slice(0, 8)}`;
  const [direct, polled, other] = ['direct', 'polled', 'other'].map((name) => `${league}-${name}`) as [string, string, string];
  const games = [direct, polled, other];
  const runId = randomUUID();

  t.after(async () => {
    globalThis.fetch = realFetch;
    const removed = await Promise.all([
      client.from('provider_offer_history').delete().in('provider_event_id', games).gte('snapshot_at', SEEN).lte('snapshot_at', NOW),
      client.from('provider_offer_current').delete().in('provider_event_id', games),
      client.from('provider_cycle_status').delete().eq('run_id', runId),
    ]);
    removed.push(await client.from('system_runs').delete().eq('id', runId));
    assert.deepEqual(removed.map(({ error }) => error), [null, null, null, null]);
    const left = await client.from('provider_offer_current').select('id').in('provider_event_id', games);
    assert.deepEqual([left.error, left.data], [null, []], 'nothing may be left behind');
  });

  const price = (game: string, name: string, snapshotAt: string) => ({
    id: randomUUID(), provider_key: 'sgo', provider_event_id: game, provider_market_key: `work1528-${name}`, provider_participant_id: null,
    bookmaker_key: null, line: 8.5, over_odds: -110, under_odds: -110, devig_mode: 'PAIRED', is_opening: false, is_closing: false,
    snapshot_at: snapshotAt, created_at: snapshotAt, idempotency_key: `${game}:${name}:current`,
  });
  const prices = [
    ...[direct, polled].flatMap((game) => [price(game, 'a', GONE), price(game, 'b', SEEN), price(game, 'c', GONE), price(game, 'd', SEEN), price(game, 'e', SEEN)]),
    price(other, 'a', SEEN),
  ];
  const book = await client.from('sportsbooks').upsert({ id: 'sgo', display_name: 'SGO' }, { onConflict: 'id', ignoreDuplicates: true });
  const current = await client.from('provider_offer_current').insert(prices.map((row) => ({ ...row, identity_key: row.idempotency_key })));
  const started = await client.from('system_runs').insert({ id: runId, run_type: 'proof.work1528', status: 'succeeded', actor: 'ci', finished_at: LAST_POLL });
  assert.deepEqual([book.error, current.error, started.error], [null, null, null]);
  const saved = async (game: string) => {
    const { data, error } = await client.from('provider_offer_history').select('provider_market_key').eq('provider_event_id', game)
      .gte('snapshot_at', SEEN).lte('snapshot_at', NOW).order('provider_market_key');
    assert.equal(error, null);
    return (data ?? []).map((row) => row.provider_market_key.replace('work1528-', '')).join('');
  };

  // 1. A day without a partition.
  const alone = await client.from('provider_offer_history').insert(price(direct, 'a', GONE));
  assert.match(alone.error?.message ?? '', /no partition of relation/, '2015 has a partition, so this would prove nothing');
  const window = { providerKey: 'sgo', providerEventId: direct, snapshotAtOrAfter: GONE, snapshotAtOrBefore: NOW };
  assert.deepEqual(await repository.saveSkippedOffers(window), { saved: 3, tooOld: 2 });
  assert.equal(await saved(direct), 'bde', 'only the prices of the missing day are left out');

  // 2. A poll after both games came within 3 hours of the start. One game's copy is refused.
  await repository.upsertCycleStatus({
    runId, providerKey: 'sgo', league, cycleSnapshotAt: LAST_POLL, stageStatus: 'merged',
    metadata: { [HISTORY_STATE_KEY]: Object.fromEntries([polled, other].map((game) => [game, { startsAt: START, savedAt: GONE, seenAt: LAST_POLL, unsavedFrom: GONE }])) },
  });
  const warnings: string[] = [];
  const schedule = new OddsHistorySchedule(repository, 'sgo', league, (message) => warnings.push(message));
  const events = [polled, other].map((providerEventId) => ({ providerEventId, startsAt: START }));
  refusedGame = polled;
  await schedule.startCycle(NOW, events);
  refusedGame = null;
  assert.ok(refusals.length > 0 && refusals.every((status) => status >= 400), `the public key could write to history: ${refusals.join()}`);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, new RegExp(`${polled} not copied, trying again next poll`));
  assert.doesNotMatch(warnings[0]!, /no partition of relation/);
  assert.deepEqual([await saved(polled), await saved(other)], ['', 'a'], 'the other game is still copied');
  assert.notEqual(schedule.state()[polled]!.unsavedFrom, null, 'the refused game stays marked');

  // 3. The next poll copies it, and says what could not be kept.
  await schedule.startCycle(NOW, events);
  assert.equal(await saved(polled), 'bde');
  assert.equal(schedule.state()[polled]!.unsavedFrom, null);
  assert.match(warnings[1] ?? '', new RegExp(`2 skipped price\\(s\\) of ${polled} are older`));
});

test('WORK-2026121527, real database: one duplicate or refused result does not cost the rest of its game', { skip, timeout: 120_000 }, async (t) => {
  const environment = loadEnvironment();
  assert.ok(isApprovedLiveProofTarget(environment.SUPABASE_URL ?? '', process.env), 'refusing any target other than approved staging or an opted-in disposable database');
  const connection = createServiceRoleDatabaseConnectionConfig(environment);
  const client = createDatabaseClientFromConnection(connection);
  const { events, gradeResults } = createDatabaseIngestorRepositoryBundle(connection);
  const externalId = `work1527-${run}-${randomUUID().slice(0, 8)}`;

  t.after(async () => {
    const game = await client.from('events').select('id').eq('external_id', externalId);
    assert.equal(game.error, null);
    const ids = (game.data ?? []).map((row) => row.id);
    const results = await client.from('game_results').delete().in('event_id', ids);
    const removed = await client.from('events').delete().in('id', ids);
    assert.deepEqual([results.error, removed.error], [null, null]);
    const left = await client.from('events').select('id').eq('external_id', externalId);
    assert.deepEqual([left.error, left.data], [null, []], 'nothing may be left behind');
  });

  const event = await events.upsertByExternalId({
    externalId, sportId: 'MLB', eventName: externalId, eventDate: SEEN.slice(0, 10), status: 'completed', metadata: {},
  });
  const result = (marketKey: string, actualValue: number, second = 1) => ({
    eventId: event.id, participantId: null, marketKey, actualValue, source: 'sgo', sourcedAt: at(second),
  });

  // The total is stored as 8. A second one is a duplicate, and may not change it.
  assert.deepEqual(await gradeResults.insertMany([result('game_total_ou', 8)]), []);
  const already = await gradeResults.insertMany([result('first', 1, 2), result('game_total_ou', 9, 2), result('last', 2, 2)]);
  assert.deepEqual(already.map((row) => Number(row.actual_value)), [8]);

  // The table refuses a value this large.
  await assert.rejects(gradeResults.insertMany([result('before-refused', 3), result('refused', 1_000_000), result('after-refused', 4)]), /game_results_actual_value_finite/);
  const stored = (await gradeResults.listByEvent(event.id)).map((row) => [row.market_key, Number(row.actual_value)]);
  assert.deepEqual(Object.fromEntries(stored), { 'game_total_ou': 8, first: 1, last: 2, 'before-refused': 3, 'after-refused': 4 });
});

test('WORK-2026122402, real database: a game import keeps a player\'s stored details, and overlapping writers do not undo each other', { skip, timeout: 120_000 }, async (t) => {
  const environment = loadEnvironment();
  assert.ok(isApprovedLiveProofTarget(environment.SUPABASE_URL ?? '', process.env), 'refusing any target other than approved staging or an opted-in disposable database');
  const connection = createServiceRoleDatabaseConnectionConfig(environment);
  const client = createDatabaseClientFromConnection(connection);
  const repositories = createDatabaseIngestorRepositoryBundle(connection);
  const { participants } = repositories;
  const prefix = `work2402-${run}-${randomUUID().slice(0, 8)}`;
  const playerIds = Array.from({ length: 10 }, (_, index) => `${prefix}-player-${index}`);

  t.after(async () => {
    const game = await client.from('events').select('id').eq('external_id', prefix);
    assert.equal(game.error, null);
    const ids = (game.data ?? []).map((row) => row.id);
    const links = await client.from('event_participants').delete().in('event_id', ids);
    const events = await client.from('events').delete().in('id', ids);
    const players = await client.from('participants').delete().in('external_id', playerIds);
    assert.deepEqual([links.error, events.error, players.error], [null, null, null]);
    const left = await client.from('participants').select('id').in('external_id', playerIds);
    assert.deepEqual([left.error, left.data], [null, []], 'nothing may be left behind');
  });

  // `listed: false` is a player the feed names only in its odds, with no name and no team.
  // Still to be played: a game that started before a player's last move can't move them again.
  const importGame = (teamId: string | null, { listed = true } = {}) => resolveSgoEntities([{
    providerEventId: prefix, leagueKey: 'NBA', sportKey: 'NBA', eventName: prefix, startsAt: new Date(Date.now() + 3_600_000).toISOString(), status: null, venue: null, broadcast: null,
    teams: { home: null, away: null },
    players: listed ? playerIds.map((playerId, index) => ({ playerId, teamId, displayName: `Work Player ${index}`, firstName: null, lastName: null })) : [],
    providerParticipantIds: playerIds,
  }], repositories, { upsertAttempts: 1 });
  const stored = async () => {
    const rows = await participants.listByExternalIds(playerIds);
    assert.equal(rows.length, playerIds.length);
    return rows.sort((a, b) => a.external_id!.localeCompare(b.external_id!));
  };
  const details = { availability: { status: 'out' }, headshot_url: 'https://example.test/h.png', position: 'PG', jersey_number: '3' };

  await importGame('TEAM_A');
  const created = await stored();
  for (const { id } of created) await participants.updateMetadata(id, details);

  const expectAll = async (metadata: Record<string, unknown>, message: string) => {
    const rows = await stored();
    assert.deepEqual(rows.map(({ id, display_name }) => [id, display_name]), created.map(({ id, display_name }) => [id, display_name]), message);
    for (const row of rows) {
      // The collector's own note on the team. It must always describe the stored one.
      const { game_team: note, ...rest } = row.metadata as { game_team?: { team: string } } & Record<string, unknown>;
      assert.deepEqual(rest, metadata, message);
      assert.equal(note?.team ?? metadata['team_external_id'], metadata['team_external_id'], message);
    }
  };
  await importGame('TEAM_A');
  await expectAll({ ...details, team_external_id: 'TEAM_A' }, 'the same team');
  await importGame(null, { listed: false });
  await expectAll({ ...details, team_external_id: 'TEAM_A' }, 'seen only in odds');
  await importGame('TEAM_B');
  await expectAll({ ...details, team_external_id: 'TEAM_B', jersey_number: null }, 'a new team');

  // An import, an injury report and a photo update for the same ten players, all at once.
  for (let round = 1; round <= 5; round += 1) {
    await Promise.all([
      importGame(`TEAM_${round}`),
      ...created.map(({ id }) => participants.updateMetadata(id, { availability: { status: `report ${round}` } })),
      ...created.map(({ id }) => participants.updateMetadata(id, { headshot_url: `https://example.test/${round}.png` })),
    ]);
    await expectAll({
      availability: { status: `report ${round}` }, headshot_url: `https://example.test/${round}.png`,
      position: 'PG', jersey_number: null, team_external_id: `TEAM_${round}`,
    }, `overlapping writers, round ${round}`);
  }
});
