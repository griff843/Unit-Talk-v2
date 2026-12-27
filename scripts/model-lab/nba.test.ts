import assert from 'node:assert/strict';
import test from 'node:test';
import { compareBooks } from './nba-books.js';
import { overProbability } from './models.js';
import { LEAGUES, leagueOf } from './leagues.js';
import { toGameRecord, type BookPrice, type GameRecord } from './nba-games.js';
import { shortGameRisk } from './nba-minutes.js';
import { fairPrice } from './nba-price.js';
import { projectSeason } from './nba-projection.js';
import { testOpeners } from './nba-openers.js';
import { nbaObservations, runNbaTest } from './nba-test.js';

const DAY = 86_400;
const american = (implied: number) => { const p = Math.min(0.99, implied); return p >= 0.5 ? (-100 * p) / (1 - p) : (100 * (1 - p)) / p; };
const START = Date.parse('2026-01-01T00:00:00Z') / 1000;

/** A made-up league: 8 teams of 6, fixed skill, minutes that vary. `market` prices every player at the league average or at the truth. */
function league(days: number, market: 'average' | 'truth', seed = 7): GameRecord[] {
  const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
  const poisson = (mean: number) => { let k = 0; for (let p = random(); p > Math.exp(-mean); p *= random()) k += 1; return k; };
  const skill = Array.from({ length: 48 }, (_, i) => 6 + 2 * (i % 6));
  const games: GameRecord[] = [];
  for (let d = 0; d < days; d += 1) {
    for (let g = 0; g < 4; g += 1) {
      const pair = [(g + d) % 8, (g + d + 4) % 8].map((t) => (d % 2 ? 7 - t : t));
      const game: GameRecord = { eventId: `d${d}g${g}`, startsAt: START + d * DAY + g * 600, home: `t${pair[0]}`, away: `t${pair[1]}`, players: [], props: [] };
      for (const t of pair) {
        for (let p = 0; p < 6; p += 1) {
          const id = `t${t}p${p}`;
          const mean = skill[t * 6 + p]!;
          const points = poisson(mean);
          game.players.push({ id, team: `t${t}`, seconds: 1800, stats: { points, rebounds: 1, assists: 1, threePointersMade: 1 } });
          const over = market === 'truth' ? overProbability(mean, mean, 10.5)! : 0.5;
          const prices: BookPrice[] = ['a', 'b', 'c'].map((book) => [book, 10.5, american(over * 1.04), american((1 - over) * 1.04)]);
          game.props.push({ player: id, market: 'points', actual: points, open: prices, close: prices });
        }
      }
      games.push(game);
    }
  }
  return games;
}

const projections = (games: GameRecord[]) => {
  const made: Record<string, number | null> = {};
  projectSeason(games, (game, project) => {
    for (const line of game.players) for (const market of LEAGUES.NBA.markets) made[`${game.eventId}|${line.id}|${market}`] = project(line.id, market)?.overProbability(10.5) ?? null;
  });
  return made;
};

test('a projection never uses its own game, a game still being played, or a later one', () => {
  const games = league(30, 'average');
  const cut = games.findIndex((game) => game.eventId === 'd25g0');
  const before = projections(games);
  const changed = structuredClone(games);
  for (const game of changed.slice(cut)) for (const line of game.players) { line.stats['points'] = 60; line.seconds = 300; }
  const after = projections(changed);
  // All of day 25 starts within minutes, so none of its games may inform another.
  const same = Object.keys(before).filter((key) => Number(/^d(\d+)/.exec(key)![1]) <= 25);
  assert.ok(same.some((key) => before[key] !== null));
  for (const key of same) assert.equal(after[key], before[key], key);
  assert.ok(Object.keys(before).some((key) => key.startsWith('d27') && after[key] !== before[key]));
});

test('it finds real skill that the price misses, and none when the price is right', () => {
  const score = { at: 'close' as const, scoreFrom: START + 40 * DAY, scoreBefore: START + 80 * DAY };
  const gain = (market: 'average' | 'truth') => {
    const report = runNbaTest(league(80, market), score);
    return report.models.find((model) => model.model === 'market-plus-nba')!.gainOverClose!;
  };
  assert.ok(gain('average').low > 0.05);
  assert.ok(gain('truth').value < 0.01);
});

test('opening prices are judged with older history than closing prices', () => {
  const games = league(30, 'average');
  const seen = (at: 'open' | 'close') => nbaObservations(games, at).filter((o) => o.featuresAtLine?.(10.5)['nbaOver'] !== undefined);
  assert.ok(seen('open')[0]!.startsAt > seen('close')[0]!.startsAt);
  assert.ok(seen('open').every((o) => o.startsAt - o.decidedAt === 24 * 3600));
});

test('games on or after the end date are dropped, and earlier games are not scored', () => {
  const report = runNbaTest(league(60, 'average'), { at: 'close', scoreFrom: START + 40 * DAY, scoreBefore: START + 50 * DAY });
  assert.equal(report.games, 40);
  assert.equal(report.from, new Date((START + 40 * DAY) * 1000).toISOString());
  assert.ok(Date.parse(report.to!) / 1000 < START + 50 * DAY);
});

test('an SGO game is reduced to sportsbook prices with one line on both sides', () => {
  const book = (line: string, odds: string) => ({ openOverUnder: '20.5', openOdds: '-105', closeOverUnder: line, closeOdds: odds, lastUpdatedAt: '2026-01-01T23:50:00.000Z' });
  const side = (sideID: string, books: object, score = 27) => ({ betTypeID: 'ou', periodID: 'game', statID: 'points', playerID: 'A', sideID, score, byBookmaker: books });
  const event = {
    eventID: 'e',
    status: { startsAt: '2026-01-02T00:00:00.000Z' },
    teams: { home: { teamID: 'H' }, away: { teamID: 'V' } },
    players: { A: { teamID: 'H' }, B: { teamID: 'V' } },
    results: { game: { A: { points: 27, rebounds: 4, secondsPlayed: 2100 }, B: { points: 0, secondsPlayed: 0 } } },
    odds: {
      over: side('over', { fanduel: book('24.5', '-115'), draftkings: book('24.5', '-110'), prizepicks: book('24.5', '-119'), betmgm: { closeOdds: '-110' } }),
      under: side('under', { fanduel: book('24.5', '-105'), draftkings: book('25.5', '-110') }),
      quarter: { ...side('over', { fanduel: book('6.5', '-110') }), periodID: '1q' },
    },
  };
  const game = toGameRecord(event)!;
  assert.deepEqual(game.players, [{ id: 'A', team: 'H', seconds: 2100, stats: { points: 27, rebounds: 4, assists: 0, threePointersMade: 0 } }]);
  assert.equal(game.props.length, 1);
  assert.deepEqual(game.props[0]!.close, [['fanduel', 24.5, -115, -105, 10]]);
  assert.equal(game.props[0]!.open.length, 2);
  assert.equal(toGameRecord({ ...event, status: { ...event.status, cancelled: true } }), null);
});

test('the book comparison spots the accurate book and the one off the common line', () => {
  const games = league(40, 'truth').map((game) => ({
    ...game,
    props: game.props.map((prop) => {
      const [first] = prop.close;
      const level: BookPrice[] = ['x', 'y', 'z', 'w'].map((book) => [book, 10.5, -110, -110, 5]);
      return { ...prop, close: [['sharp', 10.5, first![2], first![3], 1] as BookPrice, ['odd', 12.5, -110, -110, 90] as BookPrice, ...level] };
    }),
  }));
  const close = compareBooks(games).filter((row) => row.when === 'close');
  assert.ok(close.find((row) => row.book === 'sharp')!.gainOverOthers!.low > 0);
  assert.equal(close.find((row) => row.book === 'odd')!.otherLine, 1);
  assert.deepEqual(close.find((row) => row.book === 'odd')!.lastUpdate, [90, 90, 90]);
});

test('one fair price is read from books on different lines, and outliers and one-sided prices are set aside', () => {
  const variance = (mean: number) => mean * 1.5;
  const at = (line: number): [number, number] => {
    const p = overProbability(20, 30, line)!;
    return [american(p * 1.04), american((1 - p) * 1.04)];
  };
  const quote = (book: string, line: number): BookPrice => [book, line, ...at(line)];
  const prices = [quote('a', 19.5), quote('b', 19.5), quote('c', 20.5), quote('d', 21.5), ['stale', 19.5, 160, -200] as BookPrice, ['one-sided', 19.5, 200, null] as BookPrice, quote('novig', 20.5)];
  const fair = fairPrice(prices, variance)!;
  assert.deepEqual([...fair.trusted], ['a', 'b', 'c', 'd']);
  for (const line of [19.5, 20.5, 21.5]) {
    const expected = overProbability(20, 30, line)!;
    assert.ok(Math.abs(1 / (1 + Math.exp(-fair.books(line)!)) - expected) < 0.01);
    assert.ok(Math.abs(1 / (1 + Math.exp(-fair.exchanges(line)!)) - expected) < 0.01);
  }
  assert.equal(fair.books(19.5, 'a') === null, false);
  assert.equal(fairPrice(prices.slice(0, 2), variance), null);
});

test('version 2 bets the book on a wrong line only when that line is worth it', () => {
  const games = league(80, 'truth').map((game) => ({
    ...game,
    // A fourth book hangs a line two points too low at the price of the main one.
    props: game.props.map((prop) => ({ ...prop, close: [...prop.close, ['late', 9.5, prop.close[0]![2], prop.close[0]![3]] as BookPrice] })),
  }));
  const report = runNbaTest(games, { at: 'close', scoreFrom: START + 40 * DAY, scoreBefore: START + 80 * DAY });
  const bets = report.models.find((model) => model.model === 'v2')!;
  assert.ok(bets.bets > 50, `${bets.bets}`);
  assert.ok(bets.closingValue!.low > 0.03);
  const groups = report.betGroups.filter((group) => group.model === 'v2');
  assert.equal(groups.filter((group) => group.by === 'side').reduce((sum, group) => sum + group.bets, 0), bets.bets);
  assert.ok(groups.some((group) => group.by === 'book' && group.value === 'late'));
});

test('once learning stops, later results cannot change the model', () => {
  const games = league(80, 'average');
  const learnUntil = START + 45 * DAY;
  const run = (input: GameRecord[]) => runNbaTest(input, { at: 'close', scoreFrom: START + 50 * DAY, scoreBefore: START + 80 * DAY, learnUntil })
    .models.filter((model) => model.market === 'points');
  const flipped = structuredClone(games);
  for (const game of flipped) if (game.startsAt >= learnUntil) for (const prop of game.props) prop.actual = 0;
  const before = run(games);
  const after = run(flipped);
  assert.ok(['market-plus-nba', 'v2-lean-only', 'v2', 'v3'].every((id) => before.some((model) => model.model === id)));
  for (const [i, model] of before.entries()) {
    assert.equal(after[i]!.meanPredicted, model.meanPredicted, model.model);
    assert.notEqual(after[i]!.actualRate, model.actualRate, model.model);
  }
});

test('betting everything at a fair price loses the margin', () => {
  const { flat } = runNbaTest(league(80, 'truth'), { at: 'close', scoreFrom: START, scoreBefore: START + 80 * DAY });
  for (const row of flat.filter(({ market, price }) => market === 'all' && price === 'typical')) assert.ok(row.roi.low < -0.02 && row.roi.high > -0.08, JSON.stringify(row));
});

/** Every tenth game a player sits out, and plays only ten minutes when back. The price does not know. */
function withShortGames(days: number): GameRecord[] {
  return league(days, 'truth').map((game) => {
    const day = Number(/^d(\d+)/.exec(game.eventId)![1]);
    const phase = (id: string) => (day + Number(id[1]) * 6 + Number(id[3])) % 10;
    const out = new Set(game.players.filter((line) => phase(line.id) === 0).map((line) => line.id));
    const back = new Set(game.players.filter((line) => phase(line.id) === 1).map((line) => line.id));
    return {
      ...game,
      players: game.players.filter((line) => !out.has(line.id)).map((line) =>
        (back.has(line.id) ? { ...line, seconds: 600, stats: { ...line.stats, points: Math.floor(line.stats['points']! / 3) } } : line)),
      props: game.props.filter((prop) => !out.has(prop.player)).map((prop) => (back.has(prop.player) ? { ...prop, actual: Math.floor(prop.actual! / 3) } : prop)),
    };
  });
}

test('short games are predicted from earlier games only', () => {
  const games = withShortGames(120);
  const gap = 6 * 3600;
  const risks = shortGameRisk(games, gap);
  const mean = (short: boolean) => {
    const values = [...risks.values()].flatMap((entry) => (entry.risk !== null && entry.short === short ? [entry.risk] : []));
    return values.reduce((sum, value) => sum + value, 0) / values.length;
  };
  assert.ok(mean(true) > 5 * mean(false), `${mean(true)} ${mean(false)}`);

  const changed = structuredClone(games);
  const cut = START + 90 * DAY;
  for (const game of changed) if (game.startsAt >= cut) for (const line of game.players) { line.seconds = 300; line.stats['points'] = 60; }
  const after = shortGameRisk(changed, gap);
  const frozen = shortGameRisk(changed, gap, cut);
  const day = (key: string) => Number(/^d(\d+)/.exec(key)![1]);
  for (const [key, { risk }] of risks) {
    if (day(key) <= 90) assert.equal(after.get(key)!.risk, risk);
    if (day(key) < 90) assert.equal(frozen.get(key)!.risk, risk);
  }
});

test('version 3 gains when the price misses short games, and version 2 does not find them', () => {
  const report = runNbaTest(withShortGames(120), { at: 'close', scoreFrom: START + 70 * DAY, scoreBefore: START + 120 * DAY });
  const gain = (id: string) => report.models.find((model) => model.model === id)!.gainOverClose!;
  assert.ok(gain('v3').low > 0.005, JSON.stringify(gain('v3')));
  assert.ok(gain('v3').value > gain('v2').value + 0.005);
  assert.equal(report.shortGames.length, 5);
  assert.ok(report.shortGames[4]!.short > 0.3 && report.shortGames[0]!.short < 0.05, JSON.stringify(report.shortGames));
});

/** A book's close is compared with at least three others, so four are needed. */
const fourBooks = (days: number, market: 'average' | 'truth') => league(days, market).map((game) => ({
  ...game,
  props: game.props.map((prop) => {
    const more = (prices: BookPrice[]): BookPrice[] => [...prices, ['d', prices[0]![1], prices[0]![2], prices[0]![3]]];
    return { ...prop, open: more(prop.open), close: more(prop.close) };
  }),
}));

test('an opener is bet only when our projection sees what it missed', () => {
  const options = { scoreFrom: START + 50 * DAY, scoreBefore: START + 90 * DAY, maxExpectedReturn: 1, maxClosingValue: 1 };
  const priced = fourBooks(90, 'truth');
  const flat = fourBooks(90, 'average');
  const soft = priced.map((game, g) => ({ ...game, props: game.props.map((prop, i) => ({ ...prop, open: flat[g]!.props[i]!.open })) }));
  const all = (games: GameRecord[], model: string) => testOpeners(games, options).groups.find((group) => group.model === model && group.by === 'all');
  const found = all(soft, 'projection')!;
  assert.ok(found.roi.low > 0 && found.closingValue!.low > 0, JSON.stringify(found));
  assert.equal(found.props * 4, found.bets);
  assert.ok((all(priced, 'projection')?.closingValue?.value ?? 0) <= 0);
});

test('an opener never uses results or closing prices from inside the gap, or its own close', () => {
  const options = { scoreFrom: START + 50 * DAY, scoreBefore: START + 61 * DAY, maxExpectedReturn: 1, maxClosingValue: 1 };
  const games = fourBooks(61, 'average').map((game, g) => ({ ...game, props: game.props.map((prop) => ({ ...prop, close: g % 2 ? prop.close : prop.close.map(([book, line]) => [book, line, -150, 120] as BookPrice) })) }));
  const placed = (input: GameRecord[]) => {
    const report = testOpeners(input, options);
    return [report.openers, ...report.groups.map((group) => [group.model, group.by, group.value, group.bets, group.props])];
  };
  // Day 60 is 24 hours after day 59, so neither day may change what is bet on day 60.
  const changed = structuredClone(games);
  for (const game of changed) {
    if (Number(/^d(\d+)/.exec(game.eventId)![1]) < 59) continue;
    for (const line of game.players) line.stats['points'] = 60;
    for (const prop of game.props) { prop.actual = 60; prop.close = prop.close.map(([book, line]) => [book, line, 300, -400]); }
  }
  assert.deepEqual(placed(changed), placed(games));
  const earlier = structuredClone(changed);
  for (const game of earlier) for (const prop of game.props) prop.close = prop.close.map(([book, line]) => [book, line, 300, -400]);
  assert.notDeepEqual(placed(earlier), placed(games));
});

test('an opener worth far more than the close is counted as cancelled, not won', () => {
  const soft = fourBooks(90, 'truth').map((game, g, all) => ({ ...game, props: game.props.map((prop) => ({ ...prop, open: all[g]!.props[0]!.open })) }));
  const options = { scoreFrom: START + 50 * DAY, scoreBefore: START + 90 * DAY, maxExpectedReturn: 9 };
  const count = (maxClosingValue: number) => {
    const report = testOpeners(soft, { ...options, maxClosingValue });
    return { left: report.groups.find((group) => group.model === 'projection' && group.by === 'all')?.bets ?? 0, out: report.cancelled['projection']! };
  };
  assert.equal(count(99).out, 0);
  assert.ok(count(0.25).out > 0);
  assert.equal(count(0.25).left + count(0.25).out, count(99).left);
});

test('hockey and football games keep only the stats a player has a part in, and drop preseason', () => {
  const event = (day: string, players: Record<string, object>, statID: string, playerID: string, score: number) => ({
    eventID: 'e', status: { startsAt: `${day}T18:00:00.000Z` }, teams: { home: { teamID: 'H' }, away: { teamID: 'V' } },
    players: Object.fromEntries(Object.keys(players).map((id) => [id, { teamID: 'H' }])), results: { game: players },
    odds: { o: { betTypeID: 'ou', periodID: 'game', statID, playerID, sideID: 'over', score, byBookmaker: {} } },
  });
  const nhl = toGameRecord(event('2026-03-02', { S: { secondsPlayed: 900, shots_onGoal: 3, points: 1, assists: 0, blocks: 2 }, G: { secondsPlayed: 3600, shots_onGoal: 0, goalie_saves: 28 } }, 'goalie_saves', 'G', 28), LEAGUES.NHL)!;
  assert.deepEqual(nhl.players.map((line) => line.stats), [{ shots_onGoal: 3, points: 1, assists: 0, blocks: 2 }, { goalie_saves: 28 }]);
  const nfl = (day: string) => toGameRecord(event(day, { R: { rushing_yards: 40, rushing_attempts: 9 } }, 'receiving_yards', 'R', 0), LEAGUES.NFL);
  assert.deepEqual(nfl('2026-10-04')!.players[0], { id: 'R', team: 'H', seconds: 3600, stats: { rushing_yards: 40, receiving_yards: 0 } });
  assert.equal(nfl('2026-08-20'), null);
});

test('the other leagues run through both tests with their own markets', () => {
  const rename = (stats: Record<string, number>) => ({ goalie_saves: stats['points']! });
  const games = fourBooks(80, 'truth').map((game) => ({
    ...game, players: game.players.map((line) => ({ ...line, stats: rename(line.stats) })), props: game.props.map((prop) => ({ ...prop, market: 'goalie_saves' })),
  }));
  const period = { league: LEAGUES.NHL, scoreFrom: START + 50 * DAY, scoreBefore: START + 80 * DAY };
  const report = runNbaTest(games, { ...period, at: 'close' });
  assert.ok(report.models.some((model) => model.market === 'goalie_saves' && model.model === 'v2'));
  assert.ok(!report.models.some((model) => model.model === 'v3'));
  assert.ok(testOpeners(games, period).openers > 0);
});

test('the league comes from the folder name', () => {
  assert.equal(leagueOf('/data/sgo-nhl-history').id, 'NHL');
  assert.throws(() => leagueOf('/data/sgo-history'), /nba, nhl or nfl/);
});
