import assert from 'node:assert/strict';
import test, { mock, type TestContext } from 'node:test';
import { americanToDecimal, humanDeliveryTargets, type SubmissionPayload } from '@unit-talk/contracts';
import type { EventBrowseResult, InMemoryCapperRepository } from '@unit-talk/db';
import { ApiError } from './errors.js';
import { settlePickController } from './controllers/settle-pick-controller.js';
import { MONEYLINE_RESULT_MARKET_KEY, runGradingPass } from './grading-service.js';
import { handleSubmitPick } from './handlers/submit-pick.js';
import { getMemberPerformance } from './member-performance-service.js';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { computeRecapSummary } from './recap-service.js';
import { openScoreReview, SCORE_CHANGED_RUN_TYPE } from './score-dispute.js';
import { recordPickSettlement } from './settlement-service.js';

const CAPPER = 'griff843';
const TARGET = humanDeliveryTargets[0]!;
const AUTH = { role: 'capper' as const, capperId: CAPPER, identity: CAPPER };
const ENV = {
  UNIT_TALK_HUMAN_CAPPER_DELIVERY_ENABLED: 'true',
  UNIT_TALK_HUMAN_CAPPER_DELIVERY_ALLOWLIST: CAPPER,
  UNIT_TALK_ENABLED_TARGETS: TARGET,
  UNIT_TALK_APP_ENV: 'production',
  DISCORD_GUILD_ID: '100000000000000001',
  DISCORD_CAPPER_CHANNEL_ID: '100000000000000004',
};
const SUBMITTED = '2026-12-20T20:00:00.000Z';
const START = '2026-12-21T00:30:00.000Z';
const GRADED = '2026-12-21T03:50:00.000Z';
const RECAP = '2026-12-21T16:00:00.000Z';
const quiet = { warn() {}, info() {}, error() {} };

function clock(when: string) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: Date.parse(when) });
}

/** Three NBA games and an NHL one, each with a home and an away team. */
async function world(t: TestContext) {
  const before = Object.fromEntries(Object.keys(ENV).map((key) => [key, process.env[key]]));
  Object.assign(process.env, ENV);
  t.after(() => {
    mock.timers.reset();
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  clock(SUBMITTED);
  const repos = createInMemoryRepositoryBundle();
  (repos.cappers as InMemoryCapperRepository).seed({
    id: CAPPER, display_name: CAPPER, active: true,
    metadata: { discord: {
      guildId: ENV.DISCORD_GUILD_ID,
      picksChannelId: '100000000000000002',
      discussionChannelId: '100000000000000003',
    } },
    created_at: SUBMITTED, updated_at: SUBMITTED,
  });
  await repos.killSwitch!.setKilled({ target: TARGET, killed: false, actor: 'fixture' });
  await repos.killSwitch!.setKilled({ target: 'human-capper-recaps', killed: false, actor: 'fixture' });

  const browse = new Map<string, EventBrowseResult>();
  repos.referenceData.getEventBrowse = async (id) => browse.get(id) ?? null;
  const game = async (away: string, home: string, sport = 'NBA') => {
    const eventName = `${away} @ ${home}`;
    const event = await repos.events.upsertByExternalId({
      sportId: sport, eventName, eventDate: '2026-12-20', externalId: eventName, status: 'scheduled',
      metadata: {
        starts_at: START, source: 'sgo', providerKey: 'sgo', ingestionSource: 'ingestor.cycle',
        ingestionCycleRunId: '00000000-0000-4000-8000-000000000001',
      },
    });
    const sides = [];
    for (const [displayName, role] of [[away, 'away'], [home, 'home']] as const) {
      const team = await repos.participants.upsertByExternalId({
        externalId: `${displayName}_${sport}`, displayName, participantType: 'team',
        sport, league: sport, metadata: {},
      });
      await repos.eventParticipants.upsert({ eventId: event.id, participantId: team.id, role });
      sides.push({ participantId: team.id, displayName, participantType: 'team' as const, role });
    }
    browse.set(event.id, {
      eventId: event.id, externalId: eventName, eventName, eventDate: '2026-12-20', startTime: START,
      status: 'scheduled', sportId: sport, leagueId: sport.toLowerCase(), offers: [],
      participants: sides.map((side) => ({
        ...side, canonicalId: side.participantId, teamId: side.participantId, teamName: side.displayName,
      })),
    });
    const finish = () =>
      repos.events.upsertByExternalId({
        sportId: sport, eventName, eventDate: '2026-12-20', externalId: eventName, status: 'completed',
        metadata: event.metadata as Record<string, unknown>,
      });
    return { id: event.id, eventName, sport, away: sides[0]!, home: sides[1]!, finish };
  };
  const games = {
    a: await game('Aces', 'Bears'),
    b: await game('Colts', 'Drakes'),
    c: await game('Eagles', 'Foxes'),
    ice: await game('Gulls', 'Hawks', 'NHL'),
    diamond: await game('Jays', 'Kites', 'MLB'),
  };
  type Game = typeof games.a;

  const leg = (
    on: Game, market: string, selection: string, odds: number, line?: number, side?: Game['away'],
  ) => ({
    market, selection, odds, ...(line === undefined ? {} : { line }), eventName: on.eventName,
    metadata: {
      sport: on.sport, eventName: on.eventName, eventId: on.id, date: '2026-12-20', eventTime: START,
      ...(side ? { team: side.displayName, teamId: side.participantId } : {}),
      participantResolution: {
        resolution: 'canonical', sportId: on.sport, eventId: on.id, eventName: on.eventName,
        away: bare(on.away), home: bare(on.home), ...(side ? { team: bare(side) } : {}),
      },
    },
  });
  const over = (on: Game, line: number, odds = -110) =>
    leg(on, 'game_total_ou', `Over ${line}`, odds, line);
  const moneyline = (on: Game, odds: number) =>
    leg(on, 'moneyline', on.away.displayName, odds, undefined, on.away);

  const submit = async (
    legs: unknown[],
    extra: { odds?: number; mode?: string; stakeUnits?: number; metadata?: Record<string, unknown> } = {},
  ) => {
    const response = await handleSubmitPick({
      auth: AUTH,
      body: {
        source: 'smart-form', market: 'parlay', selection: 'parlay', submittedBy: CAPPER,
        stakeUnits: extra.stakeUnits ?? 2, ...(extra.odds === undefined ? {} : { odds: extra.odds }),
        metadata: {
          ticketType: 'parlay', distributionMode: extra.mode ?? 'delivery-eligible', capper: CAPPER,
          sportsbook: 'DraftKings', ...extra.metadata,
        },
        legs,
      } as unknown as SubmissionPayload,
    }, repos);
    if (!response.body.ok) {
      const { code, message } = response.body.error;
      throw new ApiError(response.status, code, message);
    }
    return response.body.data;
  };
  const post = async (pickId: string) => {
    const [row] = await repos.outbox.listByPickId(pickId);
    await repos.outbox.markSent(row!.id);
    const channelId = '100000000000000002';
    const messageId = '100000000000000009';
    await repos.receipts.record({
      outboxId: row!.id, receiptType: 'discord.message', status: 'sent', channel: channelId,
      externalId: messageId,
      payload: {
        adapter: 'discord', dryRun: false, target: `discord:${TARGET}`, outboxId: row!.id, messageId,
        channelId, route: 'capper-pinned', capperId: CAPPER, guildId: ENV.DISCORD_GUILD_ID,
      },
    });
    await repos.picks.updatePickLifecycleState(pickId, 'posted');
  };
  const total = async (on: Game, value: number) => {
    await on.finish();
    return repos.gradeResults.insert({
      eventId: on.id, participantId: null, marketKey: 'game_total_ou', actualValue: value,
      source: 'sgo', sourcedAt: GRADED,
    });
  };
  const winner = async (on: Game, away: boolean) => {
    await on.finish();
    for (const [side, won] of [[on.away, away], [on.home, !away]] as const) {
      await repos.gradeResults.insert({
        eventId: on.id, participantId: side.participantId, marketKey: MONEYLINE_RESULT_MARKET_KEY,
        actualValue: won ? 1 : 0, source: 'sgo', sourcedAt: GRADED,
      });
    }
  };
  const grade = (when = GRADED) => {
    clock(when);
    return runGradingPass(repos, { now: () => new Date(), logger: quiet });
  };
  const settled = async (pickId: string) => (await repos.settlements.listByPick(pickId))[0];
  const recap = async () => {
    clock(RECAP);
    return computeRecapSummary('daily', repos, new Date());
  };
  return { repos, games, leg, over, moneyline, submit, post, total, winner, grade, settled, recap };
}

function bare({ participantId, displayName, participantType }: {
  participantId: string; displayName: string; participantType: 'team';
}) {
  return { participantId, displayName, participantType };
}

function units(odds: number[], stake: number) {
  return stake * (odds.reduce((product, price) => product * americanToDecimal(price), 1) - 1);
}

function near(actual: number | null | undefined, expected: number) {
  assert.ok(actual != null && Math.abs(actual - expected) < 0.02, `${actual} is not near ${expected}`);
}

const refused = (code: string, message = /./) => (error: unknown) =>
  error instanceof ApiError && error.code === code && message.test(error.message);

test('a parlay is one pick, one delivery and a row for each leg', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const data = await w.submit([w.moneyline(a, 150), w.over(b, 210.5)]);
  assert.equal(data.deliveryPosture, 'delivered');

  const pick = (await w.repos.picks.findPickById(data.pickId))!;
  assert.deepEqual([pick.market, pick.odds, pick.stake_units], ['parlay', 377, 2]);
  assert.equal(pick.selection, '2-leg parlay: Aces ML + Over 210.5');
  const metadata = pick.metadata as Record<string, unknown>;
  assert.deepEqual(metadata['legs'], [
    { selection: 'Aces ML', eventName: a.eventName, odds: 150, startsAt: START },
    { selection: 'Over 210.5', eventName: b.eventName, odds: -110, startsAt: START },
  ]);
  assert.equal(metadata['eventTime'], START, 'the ticket shows when its first game starts');
  const legs = (await w.repos.pickLegs!.listByPickIds([pick.id])).get(pick.id)!;
  assert.deepEqual(legs.map((leg) => [leg.position, leg.market, leg.odds]), [
    [1, 'moneyline', 150], [2, 'game_total_ou', -110],
  ]);
  const rows = await w.repos.outbox.listByPickId(pick.id);
  assert.deepEqual(rows.map((row) => row.target), [`discord:${TARGET}`]);
});

test('an official parlay of any size posts without a breakdown, and with one its post carries it', async (t) => {
  const w = await world(t);
  const legs = [w.moneyline(w.games.a, 150), w.over(w.games.b, 210.5)];
  const why = 'Both starters are on a second night.';
  const send = (extra: Parameters<typeof w.submit>[1]) => w.submit(legs, { stakeUnits: 3, ...extra });
  await assert.rejects(send({ metadata: { breakdown: { why: 'x'.repeat(601) } } }), refused('BREAKDOWN_TOO_LONG'));
  assert.equal((await w.repos.picks.listByLifecycleState('validated')).length, 0);
  const posted = async (stakeUnits: number, breakdown: unknown) => {
    const data = await send({ stakeUnits, metadata: { breakdown } });
    assert.equal(data.deliveryPosture, 'delivered');
    const [row] = await w.repos.outbox.listByPickId(data.pickId);
    return (row!.payload as { metadata: Record<string, unknown> }).metadata;
  };
  assert.equal('breakdown' in (await posted(3, undefined)), false);
  assert.equal('breakdown' in (await posted(5, { why: '  ' })), false);
  assert.deepEqual((await posted(4, { why: ` ${why} `, risk: ' ', other: 'dropped' }))['breakdown'], { why });
});

test('sending the same parlay again, with its legs in another order, saves and posts nothing', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const first = await w.submit([w.moneyline(a, 150), w.over(b, 210.5)]);
  const again = await w.submit([w.over(b, 210.5), w.moneyline(a, 150)]);
  assert.equal(again.pickId, first.pickId);
  assert.equal((await w.repos.outbox.listByPickId(first.pickId)).length, 1);
});

test('every leg wins: the parlay settles once and counts once in the recap and the record', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const { pickId } = await w.submit([w.moneyline(a, 150), w.over(b, 210.5)]);
  await w.post(pickId);
  await w.winner(a, true);
  const waiting = await w.grade();
  // The leg's own reason, which the stale input alarm counts.
  assert.equal(waiting.details[0]!.reason, 'event_not_completed');
  await b.finish();
  const stale = await w.grade('2026-12-29T00:00:00.000Z');
  assert.equal(stale.details[0]!.reason, 'game_result_not_found');
  assert.equal(stale.outcomeClass, 'degraded_stale_input');
  assert.equal(await w.settled(pickId), undefined);

  await w.total(b, 220);
  assert.deepEqual((await w.grade()).details, [{ pickId, outcome: 'graded', result: 'win' }]);
  assert.equal((await w.grade()).graded, 0);
  assert.equal((await w.repos.settlements.listByPick(pickId)).length, 1);
  assert.equal((await w.repos.picks.findPickById(pickId))!.status, 'settled');

  const profit = units([150, -110], 2);
  const payload = (await w.settled(pickId))!.payload as Record<string, unknown>;
  near(payload['profitLossUnits'] as number, profit);
  assert.equal(payload['clvUnavailableReason'], 'parlay');
  const recap = (await w.recap())!;
  assert.equal(recap.record, '1-0-0');
  near(recap.netUnits, profit);
  // The database sets this when it settles a pick. The in-memory store does not.
  (await w.repos.picks.findPickById(pickId))!.settled_at = GRADED;
  const performance = await getMemberPerformance(w.repos, {
    window: 7, sport: null, capper: CAPPER, limit: 10, minPicks: 1, observedAt: RECAP,
  });
  assert.deepEqual([performance.stats.picks, performance.stats.wins], [1, 1]);
  near(performance.stats.roiPct, 377);
});

test('one lost leg loses the parlay while another leg is still open', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const { pickId } = await w.submit([w.moneyline(a, 150), w.over(b, 210.5)]);
  await w.post(pickId);
  await w.winner(a, false);
  assert.deepEqual((await w.grade()).details, [{ pickId, outcome: 'graded', result: 'loss' }]);
  assert.equal((await w.recap())!.netUnits, -2);
});

test('a pushed leg drops out and the rest is paid at its own smaller price', async (t) => {
  const w = await world(t);
  const { a, b, c } = w.games;
  const { pickId } = await w.submit([w.moneyline(a, 150), w.over(b, 210), w.over(c, 200.5, 120)]);
  await w.post(pickId);
  await w.winner(a, true);
  await w.total(b, 210);
  await w.total(c, 230);
  assert.equal((await w.grade()).graded, 1);
  assert.equal(((await w.settled(pickId))!.payload as Record<string, unknown>)['settledOdds'], 450);
  near((await w.recap())!.netUnits, 9);

  // A person who confirms the win without naming a price keeps the smaller one.
  await recordPickSettlement(pickId, byHand('win'), w.repos);
  near((await w.recap())!.netUnits, 9);
});

test('a parlay whose legs all push gives the stake back', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const { pickId } = await w.submit([w.over(a, 200), w.over(b, 210)]);
  await w.post(pickId);
  await w.total(a, 200);
  await w.total(b, 210);
  assert.equal((await w.grade()).details[0]!.result, 'push');
  assert.equal((await w.recap())!.netUnits, 0);
});

test('two legs on one game need the sportsbook price', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const legs = [w.moneyline(a, 150), w.over(a, 210), w.over(b, 200.5)];
  await assert.rejects(w.submit(legs), refused('PARLAY_PRICE_REQUIRED'));
  const { pickId } = await w.submit(legs, { odds: 600 });
  assert.equal((await w.repos.picks.findPickById(pickId))!.odds, 600);
  await w.post(pickId);
  await w.winner(a, true);
  await w.total(a, 210);
  await w.total(b, 220);
  // The two legs left are on different games, so their price is known.
  assert.equal((await w.grade()).graded, 1);
});

test('when the legs left are on one game, a person enters what the sportsbook paid', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const { pickId } = await w.submit([w.moneyline(a, 150), w.over(a, 205.5), w.over(b, 220)], { odds: 700 });
  await w.post(pickId);
  await w.winner(a, true);
  await w.total(a, 210);
  await w.total(b, 220);
  assert.equal((await w.grade()).details[0]!.reason, 'parlay_price_needs_person');
  await recordPickSettlement(pickId, { ...byHand('win'), settledOdds: 300 }, w.repos);
  assert.equal((await w.recap())!.netUnits, 6);
});

test('a Track Only parlay settles and is never sent', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const { pickId, deliveryPosture } = await w.submit(
    [w.moneyline(a, 150), w.over(b, 210.5)], { mode: 'track-only' },
  );
  assert.equal(deliveryPosture, 'track-only');
  await w.winner(a, true);
  await w.total(b, 220);
  assert.equal((await w.grade()).graded, 1);
  assert.equal((await w.settled(pickId))!.result, 'win');
  assert.deepEqual(await w.repos.outbox.listByPickId(pickId), []);
  assert.equal(await w.recap(), null);
});

test('hockey is official and settles by itself, in a parlay with another sport', async (t) => {
  const w = await world(t);
  const { a, ice } = w.games;
  const { pickId, deliveryPosture } = await w.submit([w.moneyline(a, 150), w.moneyline(ice, 120)]);
  assert.equal(deliveryPosture, 'delivered');
  await w.post(pickId);
  await w.winner(a, true);
  await w.winner(ice, true);
  assert.equal((await w.grade()).graded, 1);
  assert.equal((await w.settled(pickId))!.result, 'win');
});

test('one leg in a sport whose results a person enters holds the whole ticket, and only an official one', async (t) => {
  const w = await world(t);
  const { a, diamond } = w.games;
  const legs = [w.moneyline(a, 150), w.moneyline(diamond, 120)];
  const official = await w.submit(legs);
  assert.equal(official.deliveryPosture, 'delivered');
  await w.post(official.pickId);
  const tracked = await w.submit(legs, { mode: 'track-only', stakeUnits: 1 });
  await w.winner(a, true);
  await w.winner(diamond, true);

  const pass = await w.grade();
  const said = (id: string) => pass.details.find((detail) => detail.pickId === id);
  assert.equal(said(official.pickId)!.reason, 'sport_settled_by_hand');
  assert.equal(said(tracked.pickId)!.outcome, 'graded', 'a Track Only ticket still settles, to prove the sport');
  assert.equal(await w.settled(official.pickId), undefined);
  assert.equal(await w.recap(), null, 'nothing counts before a person enters the result');

  clock(GRADED);
  process.env.DISCORD_BOT_TOKEN = 'test-token';
  const sent: string[] = [];
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    sent.push(`${init?.method} ${decodeURIComponent(String(input))}`);
    return new Response(null, { status: 204 });
  };
  t.after(() => {
    globalThis.fetch = fetchBefore;
    delete process.env.DISCORD_BOT_TOKEN;
  });
  const entered = await settlePickController(official.pickId, {
    status: 'settled', result: 'win', source: 'operator', confidence: 'confirmed',
    evidenceRef: 'official box score', settledBy: 'griff',
  }, w.repos);
  assert.ok(entered.body.ok && entered.body.data.humanCapperRecap?.posted, JSON.stringify(entered.body));
  assert.match(sent.join('\n'), /^PUT .*\/messages\/100000000000000009\/reactions\//m, 'the result goes on the pick');
  assert.equal((await w.repos.picks.findPickById(official.pickId))!.status, 'settled');
  assert.equal((await w.recap())!.record, '1-0-0', 'the entered result counts');
});

test('a single official pick waits for a person too, also when its game is cancelled', async (t) => {
  const w = await world(t);
  const { diamond } = w.games;
  const response = await handleSubmitPick({
    auth: AUTH,
    body: {
      ...w.moneyline(diamond, 120), source: 'smart-form', submittedBy: CAPPER, stakeUnits: 1,
      metadata: {
        ...w.moneyline(diamond, 120).metadata, ticketType: 'single', capper: CAPPER,
        sportsbook: 'DraftKings', distributionMode: 'delivery-eligible',
      },
    } as unknown as SubmissionPayload,
  }, w.repos);
  assert.ok(response.body.ok, JSON.stringify(response.body));
  if (!response.body.ok) return;
  const { pickId, deliveryPosture } = response.body.data;
  assert.equal(deliveryPosture, 'delivered');
  await w.post(pickId);
  await w.winner(diamond, true);
  assert.equal((await w.grade()).details[0]!.reason, 'sport_settled_by_hand');

  const event = (await w.repos.events.findById(diamond.id))!;
  await w.repos.events.upsertByExternalId({
    sportId: 'MLB', eventName: diamond.eventName, eventDate: '2026-12-20', externalId: diamond.eventName,
    status: 'cancelled', metadata: event.metadata as Record<string, unknown>,
  });
  assert.equal((await w.grade('2026-12-25T12:00:00.000Z')).details[0]!.reason, 'sport_settled_by_hand');
  assert.equal(await w.settled(pickId), undefined);
});

test('a parlay that could not be settled correctly is refused before saving', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  await assert.rejects(w.submit([w.moneyline(a, 150)]), refused('PARLAY_INVALID'));
  await assert.rejects(
    w.submit([w.moneyline(a, 150), w.leg(b, 'first_basket', 'Colts', 400, undefined, b.away)]),
    refused('PARLAY_INVALID', /^Leg 2 .*by hand/),
  );
  const other = w.moneyline(b, 120);
  other.metadata.participantResolution.team = bare(a.away);
  await assert.rejects(w.submit([w.moneyline(a, 150), other]), /Leg 2 /);
  // Legs are checked together, and the first with a problem is still the one named.
  await assert.rejects(w.submit([other, w.leg(b, 'first_basket', 'Colts', 400, undefined, b.away)]), /Leg 1 /);
  await assert.rejects(w.submit('no legs' as never), refused('INVALID_SUBMISSION'));
  assert.equal((await w.repos.picks.listByLifecycleState('validated')).length, 0);
});

test('a client cannot choose what the saved parlay says about its legs', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const { pickId } = await w.submit([w.moneyline(a, 150), w.over(b, 210.5)], {
    metadata: { legs: [{ selection: 'A sure thing', eventName: null, odds: 100 }], sameGame: true, eventName: 'x' },
  });
  const metadata = (await w.repos.picks.findPickById(pickId))!.metadata as Record<string, unknown>;
  assert.equal((metadata['legs'] as unknown[]).length, 2);
  assert.deepEqual([metadata['sameGame'], metadata['eventName']], [false, undefined]);
});

test('a corrected score on one leg holds the parlay for a person', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const { pickId } = await w.submit([w.moneyline(a, 150), w.over(b, 210.5)]);
  await w.post(pickId);
  await w.winner(a, true);
  await w.total(b, 212);
  await w.grade();
  clock('2026-12-21T04:10:00.000Z');
  const details = {
    eventId: b.id, providerEventId: 'B', eventName: b.eventName,
    changeKeys: [`${b.id}|game_total_ou||208`],
    changes: [{ marketKey: 'game_total_ou', participantId: null, stored: 212, reported: 208 }],
    heldBecause: null, action: 'stored results kept; check any settled picks by hand',
  };
  const run = await w.repos.runs.startRun({ runType: SCORE_CHANGED_RUN_TYPE, actor: 'results-resolver', details });
  await w.repos.runs.completeRun({ runId: run.id, status: 'succeeded', details });
  assert.equal(await w.recap(), null);
  const history = await w.repos.settlements.listByPick(pickId);
  const judge = await openScoreReview(w.repos).forPick(pickId, history);
  assert.equal(judge()?.reason, 'score-disputed');
});

test('a score that changes back after a person corrected the parlay holds it again', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const report = async (when: string, reported: number) => {
    clock(when);
    const details = {
      eventId: b.id, providerEventId: 'B', eventName: b.eventName, heldBecause: null, action: 'kept',
      changeKeys: [`${b.id}|game_total_ou||${reported}`],
      changes: [{ marketKey: 'game_total_ou', participantId: null, stored: 212, reported }],
    };
    await w.repos.runs.startRun({ runType: SCORE_CHANGED_RUN_TYPE, actor: 'results-resolver', details });
  };
  const verdict = async (pickId: string) =>
    (await openScoreReview(w.repos).forPick(pickId, await w.repos.settlements.listByPick(pickId)))()?.reason;

  const legs = [w.moneyline(a, 150), w.over(b, 210)];
  const { pickId } = await w.submit(legs);
  const { pickId: repriced } = await w.submit(legs, { stakeUnits: 1 });
  await w.post(pickId);
  await w.post(repriced);
  await w.winner(a, true);
  await w.total(b, 212);
  assert.equal((await w.grade()).graded, 2);
  // Confirmed at the price it was graded at, so nothing about it is different.
  await recordPickSettlement(repriced, { ...byHand('win'), settledOdds: (await w.repos.picks.findPickById(repriced))!.odds! }, w.repos);
  await report('2026-12-21T04:00:00.000Z', 213);
  assert.equal(await verdict(pickId), undefined);
  assert.equal(await verdict(repriced), undefined);

  await report('2026-12-21T04:10:00.000Z', 208);
  assert.equal(await verdict(pickId), 'score-disputed');
  clock('2026-12-21T04:20:00.000Z');
  await recordPickSettlement(pickId, byHand('loss'), w.repos);
  // This one stays a win, but at the price without the second leg.
  await recordPickSettlement(repriced, { ...byHand('win'), settledOdds: 150 }, w.repos);
  assert.equal(await verdict(pickId), undefined);
  assert.equal(await verdict(repriced), undefined);

  await report('2026-12-21T04:30:00.000Z', 214);
  assert.equal(await verdict(pickId), 'score-disputed');
  assert.equal(await verdict(repriced), 'score-disputed');
  clock('2026-12-21T04:40:00.000Z');
  await recordPickSettlement(pickId, byHand('win'), w.repos);
  assert.equal(await verdict(pickId), undefined);
});

test('a harmless change to one leg does not reopen a parlay a person corrected for another', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const report = async (when: string, on: typeof a, reported: number) => {
    clock(when);
    await w.repos.runs.startRun({
      runType: SCORE_CHANGED_RUN_TYPE, actor: 'results-resolver',
      details: { eventId: on.id, changes: [{ marketKey: 'game_total_ou', participantId: null, stored: 212, reported }] },
    });
  };
  const verdict = async (pickId: string) =>
    (await openScoreReview(w.repos).forPick(pickId, await w.repos.settlements.listByPick(pickId)))()?.reason;

  const legs = [w.over(a, 210), w.over(b, 210)];
  const { pickId: lost } = await w.submit(legs);
  const { pickId: kept } = await w.submit(legs, { stakeUnits: 1 });
  await w.post(lost);
  await w.post(kept);
  await w.total(a, 212);
  await w.total(b, 212);
  assert.equal((await w.grade()).graded, 2);

  await report('2026-12-21T04:10:00.000Z', a, 208);
  assert.equal(await verdict(lost), 'score-disputed');
  clock('2026-12-21T04:20:00.000Z');
  await recordPickSettlement(lost, byHand('loss'), w.repos);
  // On this one the person decided the reported score was wrong.
  await recordPickSettlement(kept, byHand('win'), w.repos);

  await report('2026-12-21T04:30:00.000Z', b, 213);
  assert.equal(await verdict(lost), undefined);
  assert.equal(await verdict(kept), undefined);

  // The first leg is reported lost again, at another score.
  await report('2026-12-21T04:40:00.000Z', a, 207);
  assert.equal(await verdict(lost), undefined);
  assert.equal(await verdict(kept), 'score-disputed');

  // And now it did win after all.
  await report('2026-12-21T04:50:00.000Z', a, 214);
  assert.equal(await verdict(lost), 'score-disputed');
});

test('a leg that changes does not hold a parlay another leg lost', async (t) => {
  const w = await world(t);
  const { a, b } = w.games;
  const { pickId } = await w.submit([w.moneyline(a, 150), w.over(b, 210.5)]);
  await w.post(pickId);
  await w.winner(a, false);
  await w.total(b, 212);
  await w.grade();
  clock('2026-12-21T04:10:00.000Z');
  await w.repos.runs.startRun({
    runType: SCORE_CHANGED_RUN_TYPE, actor: 'results-resolver',
    details: { eventId: b.id, changes: [{ marketKey: 'game_total_ou', participantId: null, stored: 212, reported: 208 }] },
  });
  const judge = await openScoreReview(w.repos).forPick(pickId, await w.repos.settlements.listByPick(pickId));
  assert.equal(judge(), null);
});

test('a later correction to one lost leg does not change what an earlier recap could know', async (t) => {
  const w = await world(t);
  const { a, b, c } = w.games;
  const { pickId } = await w.submit([w.over(a, 210), w.over(b, 210), w.over(c, 210)]);
  await w.post(pickId);
  await w.total(a, 200);
  await w.total(b, 200);
  await w.total(c, 220);
  await w.grade();
  for (const [game, when] of [[a, '2026-12-21T05:00:00.000Z'], [b, '2026-12-22T05:00:00.000Z']] as const) {
    clock(when);
    await w.repos.runs.startRun({
      runType: SCORE_CHANGED_RUN_TYPE, actor: 'results-resolver',
      details: { eventId: game.id, changes: [{ marketKey: 'game_total_ou', participantId: null, stored: 200, reported: 220 }] },
    });
  }
  const judge = await openScoreReview(w.repos).forPick(pickId, await w.repos.settlements.listByPick(pickId));
  assert.equal(judge(Date.parse('2026-12-21T16:00:00.000Z')), null);
  assert.equal(judge()?.reason, 'score-disputed');
});

function byHand(result: 'win' | 'loss') {
  return {
    status: 'settled' as const, result, source: 'operator' as const, confidence: 'confirmed' as const,
    evidenceRef: 'https://example.test/box-score', settledBy: 'fixture-operator',
  };
}
