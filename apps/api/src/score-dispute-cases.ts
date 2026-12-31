/**
 * WORK-2026122611: a settled pick whose score the feed corrects later. Loaded by
 * grading-service.test.ts, which CI runs.
 *
 * The real grading pass settles every pick here and the real hand-settlement path answers
 * the disputes. Only the change records are written by hand, in the collector's own shape.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { mock, type TestContext } from 'node:test';
import type { SettlementRecord } from '@unit-talk/db';
import { getAlertSignalQuality } from './alert-query-service.js';
import { readOutcomeAtValue } from './graded-outcome.js';
import { runGradingPass } from './grading-service.js';
import { getModelPerformanceReport } from './model-performance-service.js';
import { createInMemoryRepositoryBundle } from './persistence.js';
import { computeRecapSummary, type RecapExclusions, type RecapPeriod } from './recap-service.js';
import { listScoreDisputes } from './score-dispute-list.js';
import {
  openScoreReview,
  SCORE_CHANGE_READ_LIMIT,
  SCORE_CHANGED_RUN_TYPE,
} from './score-dispute.js';
import { createApiRuntimeDependencies, createApiServer } from './server.js';
import { recordPickSettlement } from './settlement-service.js';
import { processSubmission } from './submission-service.js';

// Sunday evening, 7:30 PM ET. The daily and weekly windows both close Monday at 16:00Z, the
// daily posts then and the weekly posts at 23:00Z.
const START = '2026-12-21T00:30:00.000Z';
const GRADED = '2026-12-21T03:50:00.000Z';
const CHANGED = '2026-12-21T04:10:00.000Z';
const MONDAY_DAILY = '2026-12-21T16:00:00.000Z';
const MONDAY_WEEKLY = '2026-12-21T23:00:00.000Z';
const REVIEWED = '2026-12-22T01:00:00.000Z';
const TUESDAY_DAILY = '2026-12-22T16:00:00.000Z';
const NEXT_WEEKLY = '2026-12-28T23:00:00.000Z';
const TOTAL_KEY = 'game_total_ou';
const POINTS_KEY = 'player_points_ou';
const quiet = { warn() {}, info() {}, error() {} };

function clock(when: string) {
  mock.timers.reset();
  mock.timers.enable({ apis: ['Date'], now: Date.parse(when) });
}

async function world(t: TestContext) {
  t.after(() => mock.timers.reset());
  clock('2026-12-20T20:00:00.000Z');
  const repos = createInMemoryRepositoryBundle();
  const person = (externalId: string, participantType: 'team' | 'player', displayName: string) =>
    repos.participants.upsertByExternalId({
      externalId, displayName, participantType, sport: 'NBA', league: 'NBA', metadata: {},
    });
  const home = await person('NORTH_NBA', 'team', 'North');
  const away = await person('SOUTH_NBA', 'team', 'South');
  const ann = await person('ANN_NBA', 'player', 'Ann Lee');
  const bea = await person('BEA_NBA', 'player', 'Bea Kim');
  const game = async (externalId: string, eventName: string) => {
    const event = await repos.events.upsertByExternalId({
      sportId: 'NBA', eventName, eventDate: '2026-12-20', externalId, status: 'completed',
      metadata: {
        starts_at: START, source: 'sgo', providerKey: 'sgo', ingestionSource: 'ingestor.cycle',
        ingestionCycleRunId: '00000000-0000-4000-8000-000000000001',
      },
    });
    for (const [participant, role] of [
      [home, 'home'], [away, 'away'], [ann, 'competitor'], [bea, 'competitor'],
    ] as const) {
      await repos.eventParticipants.upsert({
        eventId: event.id, participantId: participant.id, role,
      });
    }
    return event;
  };
  const main = await game('MAIN', 'South at North');
  const other = await game('OTHER', 'South at North, second game');

  const pick = async (
    selection: string,
    line: number,
    extra: {
      market?: string; event?: typeof main; metadata?: Record<string, unknown>;
      trackOnly?: boolean; source?: 'api' | 'alert-agent';
    } = {},
  ) => {
    const event = extra.event ?? main;
    const { pick: saved } = await processSubmission({
      source: extra.source ?? 'api', submittedBy: 'fixture', eventName: event.event_name,
      market: extra.market ?? 'game_total_ou', selection, line, odds: 100, stakeUnits: 1,
      metadata: {
        sport: 'NBA', eventName: event.event_name, date: '2026-12-20', eventTime: START,
        eventId: event.id, ...(extra.trackOnly ? { distributionMode: 'track-only' } : {}),
        ...extra.metadata,
      },
    }, repos);
    if (!extra.trackOnly) {
      const row = await repos.outbox.enqueue({
        pickId: saved.id, target: 'discord:best-bets', payload: {},
        idempotencyKey: `delivery:${saved.id}`,
      });
      await repos.outbox.markSent(row.id);
      await repos.picks.updatePickLifecycleState(saved.id, 'posted');
    }
    return saved.id;
  };
  const result = (marketKey: string, value: number, participantId: string | null = null, eventId = main.id) =>
    repos.gradeResults.insert({
      eventId, participantId, marketKey, actualValue: value, source: 'sgo', sourcedAt: GRADED,
    });
  const grade = async (when: string = GRADED) => {
    clock(when);
    return runGradingPass(repos, { now: () => new Date(), logger: quiet });
  };
  /** The record the collector writes. It says "stored results kept". */
  const change = async (
    when: string, stored: number, reported: number,
    where: { eventId?: string; marketKey?: string; participantId?: string | null } = {},
  ) => {
    clock(when);
    const { eventId = main.id, marketKey = TOTAL_KEY, participantId = null } = where;
    const details = {
      eventId, providerEventId: 'MAIN', eventName: 'South at North',
      changeKeys: [`${eventId}|${marketKey}|${participantId ?? ''}|${reported}`],
      changes: [{ marketKey, participantId, stored, reported }],
      heldBecause: null, action: 'stored results kept; check any settled picks by hand',
    };
    const run = await repos.runs.startRun({ runType: 'results.score_changed', actor: 'results-resolver', details });
    await repos.runs.completeRun({ runId: run.id, status: 'succeeded', details });
  };
  const byHand = async (pickId: string, answer: 'win' | 'loss' | 'void', when = REVIEWED, source: 'operator' | 'api' = 'operator') => {
    clock(when);
    return recordPickSettlement(pickId, {
      status: 'settled', result: answer, source, confidence: 'confirmed',
      evidenceRef: 'https://example.test/box-score', settledBy: 'fixture-operator',
      operatorGradingContext: {
        outcomeBasis: 'official box score', resultSourceUrl: 'https://example.test/box-score',
        observedAt: when,
      },
    }, repos);
  };
  const recap = async (when: string, period: RecapPeriod = 'daily') => {
    clock(when);
    const exclusions: RecapExclusions = { deliveryStop: 0 };
    const summary = await computeRecapSummary(period, repos, new Date(), undefined, exclusions);
    return { record: summary?.record ?? null, picks: summary?.picks ?? [], leftOut: exclusions.leftOut ?? {} };
  };
  await repos.killSwitch!.setKilled({ target: 'best-bets', killed: false, actor: 'fixture' });
  return { repos, main, other, home, away, ann, bea, pick, result, grade, change, byHand, recap };
}

const rowsOf = async (
  w: Awaited<ReturnType<typeof world>>, pickId: string,
): Promise<SettlementRecord[]> => structuredClone(await w.repos.settlements.listByPick(pickId));

/** One graded pick: 212 points, Over 210.5, a win. */
async function gradedOver(t: TestContext, extra: Parameters<Awaited<ReturnType<typeof world>>['pick']>[2] = {}) {
  const w = await world(t);
  const id = await w.pick('Over 210.5', 210.5, extra);
  await w.result(TOTAL_KEY, 212);
  const pass = await w.grade();
  assert.deepEqual(pass.details, [{ pickId: id, outcome: 'graded', result: 'win' }]);
  return { ...w, id };
}

test('a corrected score holds the settled pick out of the recap, lists it, and changes no settlement', async (t) => {
  const w = await gradedOver(t);
  const before = await rowsOf(w, w.id);
  await w.change(CHANGED, 212, 208);

  const daily = await w.recap(MONDAY_DAILY);
  assert.deepEqual([daily.record, daily.leftOut], [null, { 'score-disputed': 1 }]);
  const list = await listScoreDisputes(w.repos);
  assert.equal(list.complete, true);
  assert.equal(list.disputes.length, 1);
  const [dispute] = list.disputes;
  assert.deepEqual(
    [dispute!.pickId, dispute!.selection, dispute!.currentResult, dispute!.reason],
    [w.id, 'Over 210.5', 'win', 'score-disputed'],
  );
  assert.deepEqual(
    dispute!.changes.map((c) => [c.stored, c.reported, c.outcome]),
    [[212, 208, 'loss']],
  );
  assert.deepEqual(await rowsOf(w, w.id), before);
});

test('correcting a disputed pick by hand puts the new result in the next recap once', async (t) => {
  const w = await gradedOver(t);
  const [original] = await rowsOf(w, w.id);
  await w.change(CHANGED, 212, 208);
  assert.equal((await w.recap(MONDAY_DAILY)).record, null);
  assert.equal((await w.recap(MONDAY_WEEKLY, 'weekly')).record, null);
  await w.byHand(w.id, 'loss');

  const daily = await w.recap(TUESDAY_DAILY);
  assert.deepEqual([daily.record, daily.leftOut], ['0-1-0', {}]);
  assert.deepEqual([daily.picks[0]!.corrected, daily.picks[0]!.previousResult], [true, 'win']);
  assert.equal((await w.recap(NEXT_WEEKLY, 'weekly')).record, '0-1-0');
  assert.deepEqual((await listScoreDisputes(w.repos)).disputes, []);
  const rows = await rowsOf(w, w.id);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.find((row) => row.id === original!.id), original);
  assert.equal(rows.find((row) => row.source === 'operator')!.corrects_id, original!.id);
});

test('confirming the same result by hand releases it, with no correction label', async (t) => {
  const w = await gradedOver(t);
  await w.change(CHANGED, 212, 208);
  await w.byHand(w.id, 'win');
  const daily = await w.recap(TUESDAY_DAILY);
  assert.deepEqual([daily.record, daily.leftOut], ['1-0-0', {}]);
  assert.equal(daily.picks[0]!.corrected, undefined);
  assert.deepEqual((await listScoreDisputes(w.repos)).disputes, []);
});

test('only a settlement by an operator answers a dispute', async (t) => {
  const w = await gradedOver(t);
  await w.change(CHANGED, 212, 208);
  await w.byHand(w.id, 'win', REVIEWED, 'api');
  assert.deepEqual((await w.recap(TUESDAY_DAILY)).leftOut, { 'score-disputed': 1 });
  await w.byHand(w.id, 'win', '2026-12-22T02:00:00.000Z');
  assert.equal((await w.recap(TUESDAY_DAILY)).record, '1-0-0');
});

test('a pick already shown before the score changed is not shown in a second daily', async (t) => {
  const w = await gradedOver(t);
  assert.equal((await w.recap(MONDAY_DAILY)).record, '1-0-0');
  await w.change('2026-12-21T17:00:00.000Z', 212, 208);
  // The weekly posts after the change, so it holds the pick back.
  assert.deepEqual((await w.recap(MONDAY_WEEKLY, 'weekly')).leftOut, { 'score-disputed': 1 });
  await w.byHand(w.id, 'loss');
  const daily = await w.recap(TUESDAY_DAILY);
  assert.deepEqual([daily.record, daily.leftOut], [null, { 'earlier-recap': 1 }]);
  assert.equal((await w.recap(NEXT_WEEKLY, 'weekly')).record, '0-1-0');
});

test('retries and duplicate change records add nothing, and an answered change stays answered', async (t) => {
  const w = await gradedOver(t);
  const before = await rowsOf(w, w.id);
  await w.change(CHANGED, 212, 208);
  await w.change('2026-12-21T04:20:00.000Z', 212, 208);
  const again = await w.grade('2026-12-21T04:30:00.000Z');
  assert.equal(again.graded, 0);
  assert.deepEqual(await rowsOf(w, w.id), before);
  assert.deepEqual((await w.recap(MONDAY_DAILY)).leftOut, { 'score-disputed': 1 });
  assert.equal((await listScoreDisputes(w.repos)).disputes.length, 1);

  await w.byHand(w.id, 'win');
  assert.equal((await w.recap(TUESDAY_DAILY)).record, '1-0-0');
  await w.grade('2026-12-22T02:00:00.000Z');
  assert.equal((await rowsOf(w, w.id)).length, 2);
  assert.deepEqual((await listScoreDisputes(w.repos)).disputes, []);

  // Another score after the answer is a new question.
  await w.change('2026-12-22T03:00:00.000Z', 212, 205);
  assert.deepEqual((await w.recap(TUESDAY_DAILY)).leftOut, { 'score-disputed': 1 });
});

test('an earlier change still counts when a later one agrees with the settled result', async (t) => {
  const w = await gradedOver(t);
  await w.change(CHANGED, 212, 208);
  await w.change('2026-12-21T04:20:00.000Z', 212, 214);
  assert.deepEqual((await w.recap(MONDAY_DAILY)).leftOut, { 'score-disputed': 1 });
});

test('unrelated picks keep counting: other game, other market, other player, same outcome', async (t) => {
  const w = await world(t);
  const player = (name: string, id: string) => ({
    market: POINTS_KEY, metadata: { player: name, playerId: id },
  });
  const ids = {
    disputed: await w.pick('Over 210.5', 210.5),
    disputedUnder: await w.pick('Under 210.5', 210.5),
    sameOutcome: await w.pick('Over 200.5', 200.5),
    otherGame: await w.pick('Over 210.5', 210.5, { event: w.other }),
    ann: await w.pick('Ann Lee Over 20.5', 20.5, player('Ann Lee', w.ann.id)),
    bea: await w.pick('Bea Kim Over 20.5', 20.5, player('Bea Kim', w.bea.id)),
  };
  await w.result(TOTAL_KEY, 212);
  await w.result(TOTAL_KEY, 212, null, w.other.id);
  await w.result(POINTS_KEY, 25, w.ann.id);
  await w.result(POINTS_KEY, 25, w.bea.id);
  assert.equal((await w.grade()).graded, 6);
  const before = await Promise.all(Object.values(ids).map((id) => rowsOf(w, id)));
  await w.change(CHANGED, 212, 208);
  await w.change(CHANGED, 25, 18, { marketKey: POINTS_KEY, participantId: w.ann.id });
  await w.change(CHANGED, 105, 98, { marketKey: 'first_half_total_ou' });

  const daily = await w.recap(MONDAY_DAILY);
  assert.equal(daily.record, '3-0-0');
  assert.deepEqual(daily.picks.map((p) => p.selection).sort(), [
    'Bea Kim Over 20.5', 'Over 200.5', 'Over 210.5',
  ]);
  assert.deepEqual(daily.leftOut, { 'score-disputed': 3 });
  assert.deepEqual(
    (await listScoreDisputes(w.repos)).disputes.map((d) => d.pickId).sort(),
    [ids.disputed, ids.disputedUnder, ids.ann].sort(),
  );
  assert.deepEqual(await Promise.all(Object.values(ids).map((id) => rowsOf(w, id))), before);
});

test('a hand-entered result and a refund are not reopened by a later score', async (t) => {
  const w = await world(t);
  const hand = await w.pick('Over 210.5', 210.5);
  await w.byHand(hand, 'win', GRADED);
  const refunded = await w.pick('Over 209.5', 209.5);
  await w.result(TOTAL_KEY, 212);
  await w.grade();
  await w.byHand(refunded, 'void', '2026-12-21T04:00:00.000Z');
  await w.change(CHANGED, 212, 208);
  const daily = await w.recap(MONDAY_DAILY);
  assert.deepEqual([daily.record, daily.leftOut], ['1-0-0', {}]);
});

test('an automatic refund is held when the feed later says the player played', async (t) => {
  const w = await world(t);
  const refund = async (selection: string, line: number, context: Record<string, unknown>) => {
    const id = await w.pick(selection, line);
    clock(GRADED);
    await w.repos.settlements.record({
      pickId: id, status: 'settled', result: 'void', source: 'grading', confidence: 'confirmed',
      evidenceRef: 'fixture://void', settledBy: 'grading-service', settledAt: GRADED,
      payload: { gradingContext: { eventId: w.main.id, ...context } },
    });
    return id;
  };
  const sat = await w.result('player_did_not_play', 1, w.ann.id);
  const satOut = await refund('Ann Lee Over 20.5', 20.5, {
    voidReason: 'player_did_not_play', gameResultId: sat.id,
  });
  await refund('Over 210.5', 210.5, { voidReason: 'event_called_off' });
  await w.change(CHANGED, 1, 0, { marketKey: 'player_did_not_play', participantId: w.ann.id });
  const [dispute, ...rest] = (await listScoreDisputes(w.repos)).disputes;
  assert.deepEqual([dispute!.pickId, dispute!.changes[0]!.outcome, rest], [satOut, null, []]);
  const daily = await w.recap(MONDAY_DAILY);
  assert.deepEqual([daily.picks.map((p) => p.result), daily.leftOut], [['void'], { 'score-disputed': 1 }]);
  await w.byHand(satOut, 'void');
  assert.deepEqual((await listScoreDisputes(w.repos)).disputes, []);
});

test('a change is counted when the stored result the pick used cannot be found', async (t) => {
  const w = await gradedOver(t);
  await w.change(CHANGED, 212, 208, { participantId: w.ann.id });
  assert.equal((await w.recap(MONDAY_DAILY)).record, '1-0-0');
  w.repos.gradeResults.listByEvent = async () => [];
  assert.deepEqual((await w.recap(MONDAY_DAILY)).leftOut, { 'score-disputed': 1 });
});

test('a changed win flag or margin disputes moneyline and spread picks', async (t) => {
  const pick = { selection: 'North -5.5', line: -5.5 };
  assert.equal(readOutcomeAtValue({ ...pick, line: null }, 'game_moneyline_win', 0), 'loss');
  assert.equal(readOutcomeAtValue(pick, 'game_moneyline_win', 110), null);
  assert.equal(readOutcomeAtValue(pick, 'game_spread_margin', 8), 'win');
  assert.equal(readOutcomeAtValue(pick, 'game_spread_margin', 5), 'loss');
  assert.equal(readOutcomeAtValue({ ...pick, line: -5 }, 'game_spread_margin', 5), 'push');
  assert.equal(readOutcomeAtValue(pick, TOTAL_KEY, 212), null);

  const w = await world(t);
  const north = { market: 'spread', metadata: { team: 'North', teamId: w.home.id } };
  await w.pick('North -5.5', -5.5, north);
  await w.result('game_spread_margin', 8, w.home.id);
  assert.equal((await w.grade()).graded, 1);
  await w.change(CHANGED, -8, -5, { marketKey: 'game_spread_margin', participantId: w.away.id });
  assert.equal((await w.recap(MONDAY_DAILY)).record, '1-0-0');
  await w.change(CHANGED, 8, 5, { marketKey: 'game_spread_margin', participantId: w.home.id });
  assert.deepEqual((await w.recap(MONDAY_DAILY)).leftOut, { 'score-disputed': 1 });
});

test('a score that changed before grading is not settled automatically', async (t) => {
  const w = await world(t);
  const held = await w.pick('Over 210.5', 210.5);
  const safe = await w.pick('Over 200.5', 200.5);
  const bea = await w.pick('Bea Kim Over 20.5', 20.5, {
    market: POINTS_KEY, metadata: { player: 'Bea Kim', playerId: w.bea.id },
  });
  await w.result(TOTAL_KEY, 212);
  await w.result(POINTS_KEY, 25, w.bea.id);
  await w.change('2026-12-21T03:40:00.000Z', 25, 18, { marketKey: POINTS_KEY, participantId: w.ann.id });
  await w.change('2026-12-21T03:40:00.000Z', 212, 208);
  const pass = await w.grade();
  assert.deepEqual(pass.details, [
    { pickId: held, outcome: 'skipped', reason: 'result_score_disputed' },
    { pickId: safe, outcome: 'graded', result: 'win' },
    { pickId: bea, outcome: 'graded', result: 'win' },
  ]);
  assert.deepEqual(await rowsOf(w, held), []);
  const list = await listScoreDisputes(w.repos);
  assert.deepEqual([list.disputes, list.heldBeforeSettling], [[], { count: 1, pickIds: [held] }]);

  await w.byHand(held, 'loss', '2026-12-21T05:00:00.000Z');
  assert.equal((await w.recap(MONDAY_DAILY)).record, '2-1-0');
  await w.grade('2026-12-21T06:00:00.000Z');
  assert.equal((await rowsOf(w, held)).length, 1);
  assert.equal((await listScoreDisputes(w.repos)).heldBeforeSettling.count, 0);
});

test('the grading record keeps a disputed pick even past its limit of 100 skipped picks', async (t) => {
  const w = await world(t);
  // Each needs its own line, or the submission is a duplicate.
  for (let line = 100.5; line < 201; line++) {
    await w.pick(`Over ${line}`, line, { event: w.other });
  }
  const held = await w.pick('Over 210.5', 210.5);
  await w.result(TOTAL_KEY, 212);
  await w.change('2026-12-21T03:40:00.000Z', 212, 208);
  assert.equal((await w.grade()).skipped, 102);
  assert.deepEqual((await listScoreDisputes(w.repos)).heldBeforeSettling, { count: 1, pickIds: [held] });
});

test('when the change records cannot be read, nothing is counted and nothing is settled', async (t) => {
  const w = await gradedOver(t);
  const waiting = await w.pick('Over 205.5', 205.5);
  const read = w.repos.runs.listByType.bind(w.repos.runs);
  w.repos.runs.listByType = async () => {
    throw new Error('fixture: database unavailable');
  };
  await assert.rejects(w.recap(MONDAY_DAILY), /database unavailable/);
  const pass = await w.grade();
  assert.deepEqual([pass.graded, pass.errors], [0, 1]);
  assert.deepEqual(await rowsOf(w, waiting), []);

  w.repos.runs.listByType = read;
  assert.equal((await w.grade()).graded, 1);
  assert.equal((await w.recap(MONDAY_DAILY)).record, '2-0-0');
  await w.repos.runs.startRun({ runType: SCORE_CHANGED_RUN_TYPE, details: { eventId: w.main.id } });
  await assert.rejects(w.recap(MONDAY_DAILY), /unreadable/);
  await assert.rejects(openScoreReview({}).changes(), /no run store/);
});

test('past the read limit, picks the unread records could concern are held and the list says so', async (t) => {
  const w = await gradedOver(t);
  const waiting = await w.pick('Over 205.5', 205.5);
  const recent = await w.pick('Over 190.5', 190.5, { event: w.other });
  await w.change('2026-12-21T04:00:00.000Z', 1, 2, { eventId: 'another-game' });
  const [record] = await w.repos.runs.listByType(SCORE_CHANGED_RUN_TYPE, 1);
  const read = w.repos.runs.listByType.bind(w.repos.runs);
  w.repos.runs.listByType = async (type, limit) =>
    type === SCORE_CHANGED_RUN_TYPE
      ? Array.from({ length: SCORE_CHANGE_READ_LIMIT }, () => record!)
      : read(type, limit);
  // Stored after the oldest record that was read, so every change to it was seen.
  clock('2026-12-21T04:03:00.000Z');
  await w.result(TOTAL_KEY, 212, null, w.other.id);
  assert.deepEqual((await w.grade('2026-12-21T04:05:00.000Z')).details, [
    { pickId: waiting, outcome: 'skipped', reason: 'result_score_changes_incomplete' },
    { pickId: recent, outcome: 'graded', result: 'win' },
  ]);
  assert.deepEqual(await rowsOf(w, waiting), []);
  const daily = await w.recap(MONDAY_DAILY);
  assert.deepEqual([daily.record, daily.leftOut], ['1-0-0', { 'score-changes-incomplete': 1 }]);
  const list = await listScoreDisputes(w.repos);
  assert.deepEqual([list.complete, list.disputes.map((d) => d.pickId)], [false, [w.id]]);
  assert.deepEqual(list.heldBeforeSettling, { count: 1, pickIds: [waiting] });
  await w.byHand(w.id, 'win', '2026-12-21T05:00:00.000Z');
  assert.equal((await w.recap(MONDAY_DAILY)).record, '2-0-0');
});

test('a pick settled again by hand is listed when its first settlement is older than the read', async (t) => {
  const w = await gradedOver(t);
  await w.byHand(w.id, 'win');
  const readRecent = w.repos.settlements.listRecent.bind(w.repos.settlements);
  w.repos.settlements.listRecent = async (limit) =>
    (await readRecent(limit)).filter((row) => row.source === 'operator');
  assert.deepEqual((await listScoreDisputes(w.repos)).disputes, []);
  await w.change('2026-12-22T02:00:00.000Z', 212, 208);
  assert.deepEqual((await listScoreDisputes(w.repos)).disputes.map((d) => d.pickId), [w.id]);
});

test('a Track Only pick is listed for review, answered by hand, and never delivered', async (t) => {
  const w = await gradedOver(t, { trackOnly: true });
  await w.change(CHANGED, 212, 208);
  assert.deepEqual((await listScoreDisputes(w.repos)).disputes.map((d) => d.pickId), [w.id]);
  await w.byHand(w.id, 'loss');
  assert.deepEqual((await listScoreDisputes(w.repos)).disputes, []);
  assert.equal((await rowsOf(w, w.id)).length, 2);
  assert.deepEqual(await w.repos.outbox.listByPickId(w.id), []);
});

test('alert quality and model performance leave a disputed result out', async (t) => {
  const w = await gradedOver(t, { source: 'alert-agent' });
  const count = async () => {
    const alerts = await getAlertSignalQuality(w.repos, new Date());
    const model = await getModelPerformanceReport(w.repos);
    return [alerts.periods['30d'].count, model.totalSettledPicks, model.scoreDisputedPickCount];
  };
  assert.deepEqual(await count(), [1, 1, 0]);
  await w.change(CHANGED, 212, 208);
  assert.deepEqual(await count(), [0, 0, 1]);
  await w.byHand(w.id, 'loss');
  assert.deepEqual(await count(), [1, 1, 0]);
});

test('recent results leave a disputed pick out, and only an operator can read the review list', async (t) => {
  const w = await gradedOver(t);
  await w.change(CHANGED, 212, 208);
  mock.timers.reset();
  const runtime = createApiRuntimeDependencies({ repositories: w.repos });
  runtime.authConfig = {
    enabled: true, failClosed: false, jwtSecret: 'score-dispute-test-secret',
    keys: new Map([
      ['operator', { role: 'operator', identity: 'operator:configured' }],
      ['bot', { role: 'submitter', identity: 'submitter:discord-bot:configured' }],
    ]),
  };
  const server = createApiServer({ runtime });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const { port } = server.address() as { port: number };
  const get = async (path: string, token?: string) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const recent = await get('/api/settlements/recent', 'operator');
  assert.deepEqual([recent.body['count'], recent.body['heldForReview']], [0, 1]);
  assert.equal((await get('/api/operator/score-disputes')).status, 401);
  assert.equal((await get('/api/operator/score-disputes', 'bot')).status, 403);
  const list = await get('/api/operator/score-disputes', 'operator');
  assert.equal(list.status, 200);
  assert.deepEqual((list.body['disputes'] as { pickId: string }[]).map((d) => d.pickId), [w.id]);
  await w.byHand(w.id, 'loss', new Date().toISOString());
  mock.timers.reset();
  assert.equal((await get('/api/settlements/recent', 'operator')).body['count'], 1);
});

test('the record type is the one the collector writes', () => {
  const writer = readFileSync(
    new URL('../../ingestor/src/results-resolver.ts', import.meta.url), 'utf8',
  );
  assert.ok(writer.includes(`RESULT_SCORE_CHANGED_RUN_TYPE = '${SCORE_CHANGED_RUN_TYPE}'`));
});

test('asking about every pick at once reads each game once, eight games at a time', async () => {
  const eventOf = (index: number) => `event-${index % 20}`;
  const running = { now: 0, most: 0 };
  const reads: string[] = [];
  const review = openScoreReview({
    runs: {
      listByType: async () =>
        Array.from({ length: 20 }, (_, index) => ({
          id: `change-${index}`, started_at: CHANGED,
          details: {
            eventId: eventOf(index), eventName: null, heldBecause: null,
            // Only the even games changed for the player these picks were graded on.
            changes: [{
              marketKey: POINTS_KEY, participantId: index % 2 ? 'someone-else' : 'ann',
              stored: 30, reported: 20,
            }],
          },
        })),
    },
    gradeResults: {
      listByEvent: async (eventId: string) => {
        reads.push(eventId);
        running.most = Math.max(running.most, ++running.now);
        await new Promise((resolve) => setImmediate(resolve));
        running.now -= 1;
        if (eventId === 'event-19') throw new Error('fixture: database unavailable');
        return [{ id: `result-${eventId}`, participant_id: 'ann' }];
      },
    },
  } as unknown as Parameters<typeof openScoreReview>[0]);
  const ask = (index: number) =>
    review.forPick(`pick-${index}`, [{
      status: 'settled', source: 'grading', result: 'win', created_at: GRADED,
      payload: {
        gradingContext: {
          eventId: eventOf(index), marketKey: POINTS_KEY, gameResultId: `result-${eventOf(index)}`,
        },
      },
    } as unknown as SettlementRecord]);
  const answers = await Promise.allSettled(Array.from({ length: 301 }, (_, index) => ask(index)));

  assert.equal(reads.length, 20);
  assert.equal(running.most, 8);
  for (const [index, answer] of answers.entries()) {
    if (index % 20 === 19) {
      assert.equal(answer.status, 'rejected', 'a failed read is never "no dispute"');
      continue;
    }
    assert.ok(answer.status === 'fulfilled');
    assert.equal(answer.value()?.reason ?? null, index % 2 ? null : 'score-disputed');
  }
});
