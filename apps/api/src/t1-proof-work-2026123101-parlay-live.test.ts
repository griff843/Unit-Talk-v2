/**
 * WORK-2026123101: a parlay against a real database, from Smart Form's request to its result.
 *
 * Runs only in the live suite list: on CI's disposable database, and on staging after a merge.
 * It refuses any other database. Every ticket is Track Only, so nothing is delivered, and the
 * rows stay, because settlement records can't be deleted.
 */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { loadEnvironment } from '@unit-talk/config';
import {
  createDatabaseClientFromConnection,
  createDatabaseRepositoryBundle,
  createServiceRoleDatabaseConnectionConfig,
  isApprovedLiveProofTarget,
} from '@unit-talk/db';
import { MONEYLINE_RESULT_MARKET_KEY, runGradingPass } from './grading-service.js';
import { handleSubmitPick } from './handlers/submit-pick.js';

const run = process.env['CI_FIXTURE_RUN_ID'];
const skip = run ? false : 'runs only in the live suite list, which sets CI_FIXTURE_RUN_ID';

test('WORK-2026123101 live: a parlay saves once with its legs, settles once, and pays the legs left', { skip, timeout: 120_000 }, async () => {
  const environment = loadEnvironment();
  assert.ok(
    isApprovedLiveProofTarget(environment.SUPABASE_URL ?? '', process.env),
    'refusing any target other than approved staging or an opted-in disposable database',
  );
  const connection = createServiceRoleDatabaseConnectionConfig(environment);
  const client = createDatabaseClientFromConnection(connection);
  const repositories = createDatabaseRepositoryBundle(connection);
  const tag = `WORK3101 ${randomUUID().slice(0, 8)}`;
  const startsAt = new Date(Date.now() - 6 * 3_600_000).toISOString();
  const date = startsAt.slice(0, 10);

  const team = (name: string) =>
    repositories.participants.upsertByExternalId({
      externalId: `${tag} ${name}`, displayName: `${tag} ${name}`, participantType: 'team',
      sport: 'NBA', league: 'NBA', metadata: { proof_issue: 'WORK-2026123101' },
    });
  const game = async (label: string) => {
    const [away, home] = [await team(`${label} away`), await team(`${label} home`)];
    const event = await repositories.events.upsertByExternalId({
      externalId: `${tag} ${label}`, sportId: 'NBA', eventName: `${away.display_name} @ ${home.display_name}`,
      eventDate: date, status: 'completed',
      metadata: {
        starts_at: startsAt, source: 'sgo', providerKey: 'sgo', ingestionSource: 'ingestor.cycle',
        ingestionCycleRunId: randomUUID(), proof_issue: 'WORK-2026123101',
      },
    });
    await repositories.eventParticipants.upsert({ eventId: event.id, participantId: away.id, role: 'away' });
    await repositories.eventParticipants.upsert({ eventId: event.id, participantId: home.id, role: 'home' });
    const side = (row: typeof away) => ({
      participantId: row.id, displayName: row.display_name, participantType: 'team',
    });
    const leg = (market: string, selection: string, odds: number, extra: Record<string, unknown> = {}, line?: number) => ({
      market, selection, odds, ...(line === undefined ? {} : { line }), eventName: event.event_name,
      metadata: {
        sport: 'NBA', eventId: event.id, eventName: event.event_name, date,
        ...extra,
        participantResolution: {
          resolution: 'canonical', sportId: 'NBA', eventId: event.id, eventName: event.event_name,
          away: side(away), home: side(home), ...(extra['teamId'] ? { team: side(home) } : {}),
        },
      },
    });
    const result = (marketKey: string, actualValue: number, participantId: string | null = null) =>
      repositories.gradeResults.insert({
        eventId: event.id, participantId, marketKey, actualValue, source: 'sgo',
        sourcedAt: new Date().toISOString(),
      });
    return {
      over: (line: number, odds: number) => leg('game_total_ou', `Over ${line}`, odds, {}, line),
      homeWins: (odds: number) =>
        leg('moneyline', home.display_name, odds, { teamId: home.id, team: home.display_name }),
      total: (value: number) => result('game_total_ou', value),
      homeWon: () => result(MONEYLINE_RESULT_MARKET_KEY, 1, home.id),
    };
  };

  const [a, b, c] = [await game('a'), await game('b'), await game('c')];
  const submit = async (legs: unknown[]) => {
    const response = await handleSubmitPick({
      body: {
        source: 'smart-form', market: 'parlay', selection: 'parlay', stakeUnits: 2, legs,
        metadata: { ticketType: 'parlay', distributionMode: 'track-only' },
      } as never,
      auth: { role: 'operator', identity: 'ci-proof' },
    }, repositories);
    assert.ok(response.body.ok, JSON.stringify(response.body));
    if (!response.body.ok) throw new Error('unreachable');
    return response.body.data.pickId;
  };

  // The same ticket sent three times at once is saved once, with one set of legs.
  const legs = [a.homeWins(150), b.over(210, -110), c.over(200.5, 120)];
  const sent = await Promise.all([submit(legs), submit([...legs].reverse()), submit(legs)]);
  const [pickId] = sent;
  assert.deepEqual(new Set(sent), new Set([pickId]));
  const saved = await client.from('pick_legs').select('position, odds, line').eq('pick_id', pickId!).order('position');
  assert.equal(saved.error, null);
  assert.equal(saved.data?.length, 3);
  assert.deepEqual(saved.data?.map((leg) => leg.position), [1, 2, 3]);
  const pick = await repositories.picks.findPickById(pickId!);
  assert.deepEqual([pick?.market, pick?.odds, Number(pick?.stake_units)], ['parlay', 950, 2]);

  // Legs are never edited after the ticket is saved, not even by the API's own login.
  const edited = await client.from('pick_legs').update({ odds: 500 }).eq('pick_id', pickId!);
  assert.equal(edited.error?.code, '42501');

  const grade = () => runGradingPass(repositories, { restrictToPickIds: new Set([pickId!]) });
  await a.homeWon();
  await b.total(210);
  const waiting = await grade();
  assert.match(waiting.details[0]?.reason ?? '', /^(event_not_completed|game_result_not_found)/, JSON.stringify(waiting));

  await c.total(230);
  const settled = await grade();
  assert.deepEqual(settled.details, [{ pickId, outcome: 'graded', result: 'win' }]);
  assert.equal((await grade()).graded, 0);

  const rows = await repositories.settlements.listByPick(pickId!);
  assert.equal(rows.length, 1);
  // The total landed on 210, so that leg dropped out: +150 and +120 are left, which is +450.
  const payload = rows[0]!.payload as Record<string, unknown>;
  assert.deepEqual([payload['settledOdds'], payload['profitLossUnits']], [450, 9]);
  assert.deepEqual(await repositories.outbox.listByPickId(pickId!), []);
});
