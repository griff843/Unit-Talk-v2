import { createReadStream, createWriteStream, existsSync, renameSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Interval } from './evaluate.js';
import { assertPrivateFolder, readHistory } from './history-download.js';
import { leagueOf } from './leagues.js';
import { compareBooks } from './nba-books.js';
import { toGameRecord, type GameRecord } from './nba-games.js';
import { testOpeners } from './nba-openers.js';
import { runNbaTest } from './nba-test.js';

/**
 * Offline. Reads one league's private history folder and prints totals only. The league is read from the folder's name.
 *   nba-cli.ts extract <folder> <from> <to>            keeps what the models need, in the same folder
 *   nba-cli.ts books <folder> <from> <to>              compares each book with the others, counts and averages only
 *   nba-cli.ts test <folder> <from> <to> open|close [last day to learn from]   scores games in that period (last day included)
 *   nba-cli.ts openers <folder> <from> <to> [hours]    bets one book's opening price, knowing only games that started that many hours earlier
 */
const day = (value: string, extraDays = 0) => {
  const seconds = Date.parse(`${value}T00:00:00Z`) / 1000 + extraDays * 86_400;
  if (!Number.isFinite(seconds)) throw new Error(`Not a date: ${value}`);
  return seconds;
};

const gamesFile = (folder: string) => join(folder, `${leagueOf(folder).id.toLowerCase()}-games.jsonl`);

async function extract(folder: string, from: string, to: string): Promise<void> {
  assertPrivateFolder(folder);
  const league = leagueOf(folder);
  const target = gamesFile(folder);
  const out = createWriteStream(`${target}.partial`, { mode: 0o600 });
  const total = { games: 0, playerLines: 0, props: 0, skipped: 0, resultDiffersFromScore: 0, playerTeamNotInGame: 0 };
  for (const event of readHistory(folder, from, to)) {
    const game = toGameRecord(event, league);
    if (!game) { total.skipped += 1; continue; }
    total.games += 1;
    total.playerLines += game.players.length;
    total.props += game.props.length;
    total.playerTeamNotInGame += game.players.filter((line) => line.team !== game.home && line.team !== game.away).length;
    const lines = new Map(game.players.map((line) => [line.id, line]));
    total.resultDiffersFromScore += game.props.filter((prop) => {
      const line = lines.get(prop.player);
      return line && prop.actual !== null && line.stats[prop.market] !== prop.actual;
    }).length;
    if (!out.write(`${JSON.stringify(game)}\n`)) await once(out, 'drain');
  }
  out.end();
  await once(out, 'finish');
  renameSync(`${target}.partial`, target);
  console.log(JSON.stringify(total));
}

async function load(folder: string, scoreBefore: number): Promise<GameRecord[]> {
  // The final test is run once, by changing `sealedFrom` in a reviewed commit, not by a flag.
  const { sealedFrom } = leagueOf(folder);
  if (scoreBefore > day(sealedFrom)) throw new Error(`Games from ${sealedFrom} on are kept for the final test.`);
  const source = gamesFile(folder);
  if (!existsSync(source)) throw new Error('Run extract first.');
  const games: GameRecord[] = [];
  for await (const line of createInterface({ input: createReadStream(source) })) {
    const game = JSON.parse(line) as GameRecord;
    if (game.startsAt < scoreBefore) games.push(game);
  }
  return games;
}

async function test(folder: string, from: string, to: string, at: 'open' | 'close', learnUntil?: string): Promise<void> {
  const scoreBefore = day(to, 1);
  const games = await load(folder, scoreBefore);
  const { models, betGroups, flat, shortGames, ...summary } = runNbaTest(games, {
    league: leagueOf(folder), at, scoreFrom: day(from), scoreBefore, ...(learnUntil ? { learnUntil: day(learnUntil, 1) } : {}),
  });
  console.log(JSON.stringify({ at, learnUntil: learnUntil ?? 'daily', ...summary }));
  console.log('model | market | n | log loss | calibration error | predicted | actual | gain over close | gain over seen price | bets | return | closing value | coverage | bets at typical price | return at typical price');
  for (const m of models) {
    console.log([
      m.model, m.market, m.predictions, m.logLoss.toFixed(4), m.calibrationError.toFixed(4), m.meanPredicted.toFixed(4), m.actualRate.toFixed(4),
      range(m.gainOverClose), range(m.gainOverDecisionPrice), m.bets, range(m.roi), range(m.closingValue), m.closingValueCoverage.toFixed(3),
      m.typical.bets, range(m.typical.roi),
    ].join(' | '));
  }
  console.log('model | split | value | bets | return');
  for (const group of betGroups.filter(({ model }) => model === 'market' || model === 'v2' || model === 'v3')) {
    console.log([group.model, group.by, group.value, group.bets, range(group.roi)].join(' | '));
  }
  console.log('short-game risk, fifths | props | predicted short | actual short | actual over | priced over');
  for (const g of shortGames) console.log([g.fifth, g.props, ...[g.risk, g.short, g.over, g.priced].map((v) => v.toFixed(4))].join(' | '));
  console.log('bet every | market | price | bets | return');
  for (const row of flat) console.log([row.side, row.market, row.price, row.bets, range(row.roi)].join(' | '));
}

const range = (value: Interval | null) => (value === null ? '-' : [value.value, value.low, value.high].map((v) => v.toFixed(4)).join(' '));

async function openers(folder: string, from: string, to: string, hours?: number): Promise<void> {
  const league = leagueOf(folder);
  const gapSeconds = hours === undefined ? league.openGapSeconds : hours * 3600;
  if (!(gapSeconds >= 86_400)) throw new Error('Use 24 hours or more.');
  const scoreBefore = day(to, 1);
  const { groups, ...summary } = testOpeners(await load(folder, scoreBefore), { league, scoreFrom: day(from), scoreBefore, gapSeconds });
  console.log(JSON.stringify({ hours: gapSeconds / 3600, ...summary }));
  console.log('model | split | value | bets | props | games | return | closing value | coverage');
  for (const g of groups) console.log([g.model, g.by, g.value, g.bets, g.props, g.games, range(g.roi), range(g.closingValue), g.closingValueCoverage.toFixed(3)].join(' | '));
}

async function main(): Promise<void> {
  const [mode, folder, from, to, at, learnUntil] = process.argv.slice(2);
  if (folder && from && to && mode === 'extract') await extract(folder, from, to);
  else if (folder && from && to && mode === 'books') {
    const start = day(from);
    const games = (await load(folder, day(to, 1))).filter((game) => game.startsAt >= start);
    for (const row of compareBooks(games)) console.log(JSON.stringify(row));
  } else if (folder && from && to && mode === 'test' && (at === 'open' || at === 'close')) await test(folder, from, to, at, learnUntil);
  else if (folder && from && to && mode === 'openers') await openers(folder, from, to, at === undefined ? undefined : Number(at));
  else {
    console.error('Usage: nba-cli.ts extract <folder> <from> <to> | books <folder> <from> <to> | test <folder> <from> <to> open|close [learn until] | openers <folder> <from> <to> [hours]');
    process.exitCode = 2;
  }
}

main().catch((error: unknown) => {
  console.error(`failed: ${error instanceof Error ? error.message : 'unknown error'}`);
  process.exitCode = 1;
});
