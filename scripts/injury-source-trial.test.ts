import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compareInjuryReadings, readInjuryList, readInjurySnapshots, readInjuryStatus,
} from '../packages/alert-runtime/src/balldontlie-injuries.js';
import { measureInjurySource, type TrialAppearance, type TrialGame } from '../packages/alert-runtime/src/injury-source-trial.js';
import { decideAvailabilityChange } from '../packages/alert-runtime/src/pick-availability.js';
import { isDaySettled, judge, LIVE_RULES, readTrialAppearance, readTrialGame, shouldSaveReading, TRIAL_RULES } from './injury-source-trial.js';

const nba = (id: number, status: string) => ({ player: { id }, status, description: 'Knee', return_date: 'Jan 4' });
const nfl = (id: number, status: string, date: string) => ({ player: { id }, status, comment: 'Ankle', date });
const list = (at: string, ...rows: unknown[]) => readInjuryList('nba', rows, at);
const who = (playerId: number) => (playerId === 99 ? null : { id: `p-${playerId}`, name: `Player ${playerId}` });

test('a status we have not seen before is unknown', () => {
  assert.equal(readInjuryStatus(' Out '), 'out');
  assert.equal(readInjuryStatus('Day-To-Day'), 'questionable');
  assert.equal(readInjuryStatus('Injured Reserve'), 'out');
  assert.equal(readInjuryStatus('Monitoring'), 'unknown');
  assert.equal(readInjuryStatus(null), 'unknown');
});

test('a change between two readings becomes a report the availability rules accept', () => {
  const before = list('2026-12-30T22:00:00Z', nba(1, 'Questionable'), nba(2, 'Out'));
  const after = list('2026-12-30T22:05:00Z', nba(1, 'Out'), nba(2, 'Out'), nba(3, 'Doubtful'), nba(99, 'Out'));
  const reports = compareInjuryReadings(before, after, who);
  assert.deepEqual(reports.map((report) => [report.participantId, report.previousStatus, report.currentStatus, report.reportedAt]), [
    ['p-1', 'questionable', 'out', '2026-12-30T22:05:00.000Z'],
    ['p-3', null, 'doubtful', '2026-12-30T22:05:00.000Z'],
  ]);
  const change = decideAvailabilityChange(reports.slice(0, 1), '2026-12-30T20:00:00Z', new Date('2026-12-30T22:06:00Z'));
  assert.equal(change?.direction, 'risk');
});

test('a first reading, a long gap and a broken list say nothing', () => {
  const full = list('2026-12-30T22:00:00Z', nba(1, 'Out'), nba(2, 'Out'), nba(3, 'Out'));
  assert.deepEqual(compareInjuryReadings(null, full, who), []);
  assert.deepEqual(compareInjuryReadings(full, list('2026-12-30T23:00:00Z', nba(1, 'Out'), nba(2, 'Out'), nba(3, 'Probable')), who), []);
  assert.deepEqual(compareInjuryReadings(full, list('2026-12-30T22:05:00Z'), who), []);
  assert.deepEqual(compareInjuryReadings(full, list('2026-12-30T21:55:00Z', nba(1, 'Probable'), nba(2, 'Out')), who), []);
});

test('leaving the list never tells members the player is available', () => {
  const reports = compareInjuryReadings(list('2026-12-30T22:00:00Z', nba(1, 'Out'), nba(2, 'Out')), list('2026-12-30T22:05:00Z', nba(2, 'Out')), who);
  assert.equal(reports[0]?.currentStatus, 'unknown');
  assert.equal(decideAvailabilityChange(reports, '2026-12-30T20:00:00Z', new Date('2026-12-30T22:06:00Z')), null);
});

test('the NFL report keeps its own time only when it falls between the readings', () => {
  const before = readInjuryList('nfl', [], '2026-12-27T17:00:00Z');
  const after = readInjuryList('nfl', [nfl(1, 'Out', '2026-12-27T17:03:00.000+00:00'), nfl(2, 'Out', '2026-12-26T12:00:00Z')], '2026-12-27T17:10:00Z');
  assert.deepEqual(compareInjuryReadings(before, after, who).map((report) => report.reportedAt), ['2026-12-27T17:03:00.000Z', '2026-12-27T17:10:00.000Z']);
});

test('with two injuries the newer report counts, or else the worse one', () => {
  assert.equal(readInjuryList('nfl', [nfl(1, 'Out', '2026-12-20T12:00:00Z'), nfl(1, 'Questionable', '2026-12-26T12:00:00Z')], '2026-12-27T17:00:00Z').players.get(1)?.status, 'questionable');
  assert.equal(list('2026-12-30T22:00:00Z', nba(1, 'Questionable'), nba(1, 'Out')).players.get(1)?.status, 'out');
});

test('snapshot rows from several pages become readings in time order', () => {
  const row = (snapshot: number, at: string, player: number) => ({ snapshot_id: snapshot, captured_at: at, player_id: player, team_id: null, status: 'Out' });
  const readings = readInjurySnapshots('nba', [
    row(2, '2026-12-30T22:10:00Z', 1), row(1, '2026-12-30T22:00:00Z', 1), row(2, '2026-12-30T22:10:00Z', 2), row(3, 'today', 3),
  ]);
  assert.deepEqual(readings.map((one) => [one.observedAt, one.players.size]), [['2026-12-30T22:00:00.000Z', 1], ['2026-12-30T22:10:00.000Z', 2]]);
});

const games: TrialGame[] = [1, 2, 3, 4, 5].map((id) => ({ id, startsAt: `2026-12-2${id}T00:00:00Z`, teamIds: [10, 20] }));
const played = (gameId: number, ...ids: number[]): TrialAppearance[] => ids.map((playerId) => ({ gameId, teamId: 10, playerId, regular: true }));
const early = [1, 2, 3, 4].flatMap((id) => played(id, 1, 2, 3, 4));

test('with our own readings, a player already out when they began late has no known warning time', () => {
  const rules = { ...TRIAL_RULES.nba, ...LIVE_RULES };
  const appearances = [...early, ...played(5, 1)];
  const readings = [
    list('2026-12-24T23:15:00Z', nba(2, 'Out')),
    list('2026-12-24T23:22:00Z', nba(2, 'Out'), nba(3, 'Out')),
  ];
  const result = measureInjurySource(games, appearances, readings, '2026-12-25T00:00:00Z', rules);
  assert.deepEqual([result.missed, result.missedListedOut, result.leadUnknown, result.leadMinutes], [3, 2, 1, [38]]);
  const earlier = measureInjurySource(games, appearances, ['22:55', '23:05', '23:15', '23:22'].map((at) => list(`2026-12-24T${at}:00Z`, nba(2, 'Out'))), '2026-12-25T00:00:00Z', rules);
  assert.deepEqual([earlier.leadUnknown, earlier.leadMinutes], [0, [65]]);
  const stopped = measureInjurySource(games, appearances, [list('2026-12-24T23:10:00Z', nba(2, 'Out'))], '2026-12-25T00:00:00Z', rules);
  assert.equal(stopped.gamesWithoutReading, 1);
});

test('an unchanged list is saved every ten minutes, and a changed one at once', () => {
  const at = Date.parse('2027-01-01T21:00:00Z');
  const last = { observedAt: new Date(at).toISOString(), previousAt: null, rows: [nba(1, 'Out'), nba(2, 'Doubtful')] };
  assert.equal(shouldSaveReading(null, [], at), true);
  assert.equal(shouldSaveReading(last, [...last.rows].reverse(), at + 60_000), false);
  assert.equal(shouldSaveReading(last, last.rows, at + 600_000), true);
  assert.equal(shouldSaveReading(last, [nba(1, 'Out'), nba(2, 'Out')], at + 60_000), true);
});

test('the trial counts who was listed out before the game and who then played', () => {
  const readings = [
    list('2026-12-24T20:00:00Z', nba(4, 'Out')),
    list('2026-12-24T22:00:00Z', nba(1, 'Out'), nba(3, 'Out')),
    list('2026-12-24T22:40:00Z', nba(1, 'Out'), nba(3, 'Out')),
    list('2026-12-24T23:20:00Z', nba(1, 'Out'), nba(2, 'Questionable'), nba(3, 'Out')),
    list('2026-12-24T23:45:00Z', nba(2, 'Out')),
  ];
  const result = measureInjurySource(games, [...early, ...played(5, 3, 4)], readings, '2026-12-25T00:00:00Z', TRIAL_RULES.nba);
  assert.equal(result.missed, 2);
  assert.equal(result.missedListedOut, 1);
  assert.deepEqual(result.leadMinutes, [120]);
  assert.deepEqual(result.notListed, [{ gameId: 5, playerId: 2, status: 'Questionable' }]);
  assert.deepEqual([result.listedOut, result.listedOutButPlayed], [2, 1]);
  assert.deepEqual([result.leftList, result.leftListAndPlayed], [1, 1]);
});

test('warning time does not reach back across a gap in the readings', () => {
  const readings = [list('2026-12-20T12:00:00Z', nba(1, 'Out')), list('2026-12-24T23:30:00Z', nba(1, 'Out'))];
  const result = measureInjurySource(games, [...early, ...played(5, 2, 3, 4)], readings, '2026-12-25T00:00:00Z', TRIAL_RULES.nba);
  assert.deepEqual(result.leadMinutes, [30]);
});

test('a game with no recent reading, or no players stored, is not measured', () => {
  const old = [list('2026-12-24T20:00:00Z', nba(1, 'Out'))];
  assert.deepEqual([measureInjurySource(games, [...early, ...played(5, 2)], old, '2026-12-25T00:00:00Z', TRIAL_RULES.nba)].map((one) => [one.games, one.gamesWithoutReading]), [[0, 1]]);
  assert.equal(measureInjurySource(games, early, old, '2026-12-25T00:00:00Z', TRIAL_RULES.nba).games, 0);
});

test('the pass mark needs enough absences, few misses, few false alarms and enough warning', () => {
  const base = {
    games: 40, gamesWithoutReading: 0, missed: 50, missedListedOut: 46, leadMinutes: Array<number>(46).fill(90), listedOut: 200, listedOutButPlayed: 2,
    leftList: 0, leftListAndPlayed: 0, notListed: [], falseOut: [], goaliesMissed: 0, goaliesMissedListedOut: 0,
  };
  assert.equal(judge(base).verdict, 'pass');
  assert.equal(judge({ ...base, missed: 20, missedListedOut: 20 }).verdict, 'not enough games');
  assert.equal(judge({ ...base, missedListedOut: 40 }).verdict, 'fail');
  assert.equal(judge({ ...base, listedOutButPlayed: 5 }).verdict, 'fail');
  assert.equal(judge({ ...base, leadMinutes: [20, 30, 90] }).verdict, 'fail');
});

test('games and appearances are read from the documented shapes', () => {
  assert.deepEqual(readTrialGame({ id: 7, date: '2026-12-29', datetime: '2026-12-30T00:00:00.000Z', home_team: { id: 1 }, visitor_team: { id: 2 } }), { id: 7, startsAt: '2026-12-30T00:00:00.000Z', teamIds: [1, 2] });
  assert.equal(readTrialGame({ id: 7, date: '2026-12-29', home_team: { id: 1 }, visitor_team: { id: 2 } }), null);
  const row = (min: unknown) => ({ game: { id: 7 }, team: { id: 1 }, player: { id: 5 }, min });
  assert.equal(readTrialAppearance('nba', row('00')), null);
  assert.equal(readTrialAppearance('nba', row('')), null);
  assert.equal(readTrialAppearance('nba', row('0:45'))?.regular, false);
  assert.equal(readTrialAppearance('nba', row('31:12'))?.regular, true);
  assert.equal(readTrialAppearance('nfl', row(undefined))?.regular, true);
});

test('hockey games and players are read from their own shapes, and a resting goalie is not a missed absence', () => {
  assert.deepEqual(
    readTrialGame({ id: 7, game_date: '2026-12-29', start_time_utc: '2026-12-30T00:00:00Z', home_team: { id: 10 }, away_team: { id: 20 } }),
    { id: 7, startsAt: '2026-12-30T00:00:00Z', teamIds: [10, 20] },
  );
  const row = (time: string, position = 'C') => ({ game: { id: 7 }, team: { id: 10 }, player: { id: 5 }, position, time_on_ice: time });
  assert.equal(readTrialAppearance('nhl', row('00:00', 'G')), null);
  assert.equal(readTrialAppearance('nhl', row('06:03'))?.regular, false);
  assert.deepEqual(readTrialAppearance('nhl', row('60:00', 'G')), { gameId: 7, teamId: 10, playerId: 5, regular: true, goalie: true });
  const withGoalie = early.map((one) => (one.playerId === 1 ? { ...one, goalie: true } : one));
  const reading = readInjuryList('nhl', [{ player: { id: 2 }, status: 'Injured Reserve' }], '2026-12-24T23:20:00Z');
  const result = measureInjurySource(games, [...withGoalie, ...played(5, 3, 4)], [reading], '2026-12-25T00:00:00Z', TRIAL_RULES.nhl);
  assert.deepEqual([result.missed, result.missedListedOut, result.goaliesMissed, result.goaliesMissedListedOut], [1, 1, 1, 0]);
});

test('a day is saved only once its last games are long over', () => {
  const day = Date.parse('2026-12-29T00:00:00Z');
  assert.equal(isDaySettled(day, Date.parse('2026-12-30T00:15:00Z')), false);
  assert.equal(isDaySettled(day, Date.parse('2026-12-30T12:00:00Z')), true);
});
