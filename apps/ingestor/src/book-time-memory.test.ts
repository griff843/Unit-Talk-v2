import assert from 'node:assert/strict';
import test from 'node:test';
import { createInMemoryIngestorRepositoryBundle } from '@unit-talk/db';
import { BookTimeMemory } from './book-time-memory.js';
import { ingestLeague } from './ingest-league.js';
import { runIngestorCycles } from './ingestor-runner.js';
import { createEmptyLineDrops, mergeLineDrops } from './sgo-fetcher.js';

const START = '2026-12-28T18:00:00.000Z';
const at = (time: string) => `2026-12-28T${time}:00.000Z`;

type Price = {
  odds: number;
  time?: string | undefined;
  /** The other side's book time. Defaults to `time`. */
  otherTime?: string;
  available?: boolean;
  otherAvailable?: boolean;
  /** Totals only. */
  line?: string;
};
type Reply = { fanduel?: Price; draftkings?: Price; consensus?: number; teamTotalTime?: string };
type Row = [poll: string, first: number | null, second: number | null];
type Offer = {
  provider_event_id: string | null;
  provider_market_key: string | null;
  bookmaker_key: string | null;
  snapshot_at: string | null;
  over_odds: number | null;
  under_odds: number | null;
};

/** `sides` are SGO's two names for the halves of one market. */
const MARKETS = {
  total: { key: 'points-all-game-ou', sides: ['over', 'under'], line: { overUnder: '217.5' } },
  moneyline: { key: 'points-{}-game-ml', sides: ['home', 'away'], line: {} },
  spread: { key: 'points-{}-game-sp', sides: ['home', 'away'], line: {} },
} as const;

function reply(eventID: string, market: keyof typeof MARKETS, prices: Reply) {
  const { key, sides, line } = MARKETS[market];
  const odds: Record<string, unknown> = Object.fromEntries(
    sides.map((side, index) => {
      const oddID = `${key.replace('{}', side)}-${side}`;
      const spread = market === 'spread' ? { spread: index === 0 ? '-3.5' : '3.5' } : {};
      const byBookmaker = Object.fromEntries(
        (['fanduel', 'draftkings'] as const).flatMap((book) => {
          const price = prices[book];
          if (!price) return [];
          const time = index === 0 ? price.time : (price.otherTime ?? price.time);
          const available = index === 0 ? price.available : price.otherAvailable;
          return [[book, {
            odds: String(index === 0 ? price.odds : -110),
            available: available ?? true,
            ...line,
            ...(price.line ? { overUnder: price.line } : {}),
            ...spread,
            ...(time === undefined ? {} : { lastUpdatedAt: time }),
          }]];
        }),
      );
      const consensus = prices.consensus === undefined
        ? {}
        : { bookOdds: String(index === 0 ? prices.consensus : -108), bookOverUnder: '217.5' };
      return [oddID, { oddID, ...consensus, byBookmaker }];
    }),
  );
  if (prices.teamTotalTime) {
    odds['points-home-game-ou-over'] = {
      oddID: 'points-home-game-ou-over',
      byBookmaker: {
        fanduel: { odds: '-115', overUnder: '108.5', available: true, lastUpdatedAt: prices.teamTotalTime },
      },
    };
  }
  return {
    eventID,
    leagueID: 'NBA',
    status: { startsAt: START, started: false, ended: false, completed: false, finalized: false, oddsAvailable: true },
    odds,
  };
}

function game(market: keyof typeof MARKETS = 'total', historical = false) {
  const eventId = 'game-1';
  const repositories = createInMemoryIngestorRepositoryBundle();
  let clock = Date.parse(at('16:00'));
  const bookTimes = new BookTimeMemory(() => clock);
  const logs: string[] = [];
  const row = (offer: Omit<Offer, 'provider_event_id' | 'provider_market_key' | 'bookmaker_key'>): Row => [
    new Date(offer.snapshot_at ?? '').toISOString().slice(11, 16),
    offer.over_odds,
    offer.under_odds,
  ];
  return {
    logs,
    poll: async (time: string, prices: Reply) => {
      clock = Date.parse(at(time));
      await ingestLeague('NBA', 'test-key', repositories, {
        snapshotAt: at(time),
        bookTimes,
        historical,
        skipResults: true,
        logger: { warn() {}, info: (line: string) => void logs.push(line) },
        fetchImpl: async () => Response.json({ data: [reply(eventId, market, prices)] }),
      });
    },
    current: (book: string | null = 'fanduel') => {
      const { currentOffers } = repositories.providerOffers as unknown as { currentOffers: Map<string, Offer> };
      const newest = [...currentOffers.values()]
        .filter((offer) => offer.bookmaker_key === book)
        .sort((a, b) => (b.snapshot_at ?? '').localeCompare(a.snapshot_at ?? ''));
      const rows = newest.filter((offer) => offer.snapshot_at === newest[0]?.snapshot_at);
      assert.equal(rows.length, 1, `one current ${book ?? 'consensus'} price`);
      return row(rows[0]!);
    },
    history: async (book = 'fanduel') =>
      (await repositories.providerOffers.listAll())
        .filter((offer) => offer.bookmaker_key === book)
        .map(row)
        .sort((a, b) => a[0].localeCompare(b[0])),
    close: async () => {
      const line = await repositories.providerOffers.findClosingLine({
        providerEventId: eventId,
        providerMarketKey: MARKETS[market].key,
        providerParticipantId: null,
        bookmakerKey: 'fanduel',
        before: START,
      });
      assert.ok(line);
      return row(line);
    },
  };
}

for (const market of ['total', 'moneyline', 'spread'] as const) {
  test(`${market}: a price the book dates earlier than the last one is not saved`, async () => {
    const nba = game(market);
    await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') } });
    await nba.poll('17:05', { fanduel: { odds: -120, time: at('16:40') } });
    assert.deepEqual(nba.current(), ['17:00', -135, -110]);
    assert.deepEqual(await nba.history(), [['17:00', -135, -110]]);
    assert.match(nba.logs.join('\n'), /"olderByBook":\{"fanduel":2\}/);
    await nba.poll('17:10', { fanduel: { odds: -140, time: at('17:08') } });
    assert.deepEqual(nba.current(), ['17:10', -140, -110]);
    assert.doesNotMatch(nba.logs.at(-1) ?? '', /olderByBook/);
  });

  for (const back of ['first', 'second'] as const) {
    test(`${market}: when only the ${back} side goes back, the whole price is skipped`, async () => {
      const nba = game(market);
      await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') } });
      const [time, otherTime] = back === 'first' ? [at('16:40'), at('17:03')] : [at('17:03'), at('16:40')];
      await nba.poll('17:05', { fanduel: { odds: 105, time, otherTime } });
      assert.deepEqual(nba.current(), ['17:00', -135, -110]);
    });
  }
}

test('an older price is refused for one poll only, then taken as what the book offers now', async () => {
  const nba = game();
  await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') } });
  const moved = { fanduel: { odds: -105, time: at('16:40'), line: '218.5' } };
  await nba.poll('17:05', moved);
  assert.deepEqual(nba.current(), ['17:00', -135, -110]);
  assert.match(
    nba.logs.join('\n'),
    /"olderSamples":\[\{"book":"fanduel","oddId":"points-all-game-ou-over","keptTime":"2026-12-28T16:58:00.000Z","keptLine":217.5,"skippedTime":"2026-12-28T16:40:00.000Z","skippedLine":218.5\}/,
  );
  await nba.poll('17:10', moved);
  assert.deepEqual(nba.current(), ['17:10', -105, -110]);
  await nba.poll('17:15', moved);
  assert.deepEqual(nba.current(), ['17:15', -105, -110]);
});

test('a second refusal needs a newer price in between, or a price that is older still', async () => {
  const nba = game();
  await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') } });
  await nba.poll('17:05', { fanduel: { odds: -120, time: at('16:40') } });
  await nba.poll('17:10', { fanduel: { odds: -135, time: at('16:58') } });
  await nba.poll('17:15', { fanduel: { odds: -120, time: at('16:40') } });
  assert.deepEqual(nba.current(), ['17:10', -135, -110]);
  await nba.poll('17:20', { fanduel: { odds: -115, time: at('16:20') } });
  assert.deepEqual(nba.current(), ['17:10', -135, -110]);
  // A clock that stepped back moves on from there.
  await nba.poll('17:25', { fanduel: { odds: -118, time: at('16:25') } });
  assert.deepEqual(nba.current(), ['17:25', -118, -110]);
});

test('reading the same market twice in one poll does not confirm an older price', () => {
  const memory = new BookTimeMemory(() => Date.parse(at('18:00')));
  const see = (time: string, poll: string) =>
    memory.newerThan('g', 'p', { bookTime: at(time), line: 1.5, poll }) !== null;
  assert.deepEqual(
    [see('17:00', 'a'), see('16:00', 'b'), see('16:00', 'b'), see('16:00', 'c')],
    [false, true, true, false],
  );
});

test('another book moving forward is still saved', async () => {
  const nba = game();
  await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') }, draftkings: { odds: -130, time: at('16:58') } });
  await nba.poll('17:05', { fanduel: { odds: -120, time: at('16:40') }, draftkings: { odds: -140, time: at('17:03') } });
  assert.deepEqual(nba.current('fanduel'), ['17:00', -135, -110]);
  assert.deepEqual(nba.current('draftkings'), ['17:05', -140, -110]);
});

test('an older price in the last reply before the start does not become the closing price', async () => {
  const nba = game();
  await nba.poll('17:50', { fanduel: { odds: -135, time: at('17:48') } });
  await nba.poll('17:55', { fanduel: { odds: -120, time: at('17:20') } });
  assert.deepEqual(await nba.close(), ['17:50', -135, -110]);
});

for (const [name, time] of [
  ['unchanged', at('16:58')],
  ['missing', undefined],
  ['unreadable', 'soon'],
  ['in the future', at('19:30')],
] as const) {
  test(`a price whose book time is ${name} is saved`, async () => {
    const nba = game();
    await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') } });
    await nba.poll('17:05', { fanduel: { odds: -140, time } });
    assert.deepEqual(nba.current(), ['17:05', -140, -110]);
    // It neither clears what is known...
    await nba.poll('17:07', { fanduel: { odds: -120, time: at('16:40') } });
    assert.deepEqual(nba.current(), ['17:05', -140, -110]);
    // ...nor blocks the good prices that follow it.
    await nba.poll('17:10', { fanduel: { odds: -145, time: at('17:08') } });
    assert.deepEqual(nba.current(), ['17:10', -145, -110]);
  });
}

test('a book time in the future does not make the next good price look old', async () => {
  const nba = game();
  await nba.poll('17:00', { fanduel: { odds: -135, time: at('19:30') } });
  await nba.poll('17:05', { fanduel: { odds: -140, time: at('17:03') } });
  assert.deepEqual(nba.current(), ['17:05', -140, -110]);
});

test('a round logs at most three skipped prices', async () => {
  const nba = game();
  const both = (time: string) => ({ fanduel: { odds: -135, time: at(time) }, draftkings: { odds: -130, time: at(time) } });
  await nba.poll('17:00', both('16:58'));
  await nba.poll('17:05', both('16:40'));
  const log = nba.logs.join('\n');
  assert.match(log, /"olderByBook":\{"draftkings":2,"fanduel":2\}/);
  assert.equal(log.match(/"skippedTime"/g)?.length, 3);
});

test('a withdrawn side that goes back does not take the other side with it', async () => {
  const nba = game();
  await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') } });
  await nba.poll('17:05', {
    fanduel: { odds: -120, time: at('17:03'), otherTime: at('16:40'), otherAvailable: false },
  });
  const rows = (await nba.history()).filter(([poll]) => poll === '17:05');
  assert.deepEqual(rows, [['17:05', -120, null]]);
});

test('a team total does not count as the game total, which shares its stored name', async () => {
  const nba = game();
  await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') }, teamTotalTime: at('16:59') });
  await nba.poll('17:05', { fanduel: { odds: -140, time: at('16:58') }, teamTotalTime: at('16:30') });
  assert.deepEqual(nba.current(), ['17:05', -140, -110]);
});

test('a finished game read again is not checked', async () => {
  const nba = game('total', true);
  await nba.poll('17:00', { fanduel: { odds: -135, time: at('16:58') } });
  await nba.poll('17:05', { fanduel: { odds: -120, time: at('16:40') } });
  assert.equal((await nba.history()).length, 2);
});

test('the runner remembers book times from one poll to the next', async () => {
  const repositories = createInMemoryIngestorRepositoryBundle();
  let clock = Date.parse(at('17:00'));
  const replies = [
    reply('game-1', 'total', { fanduel: { odds: -135, time: at('16:58') } }),
    reply('game-1', 'total', { fanduel: { odds: -120, time: at('16:40') } }),
  ];
  let poll = -1;
  await runIngestorCycles({
    repositories,
    leagues: ['NBA'],
    apiKey: 'test-key',
    skipResults: true,
    maxCycles: 2,
    pollIntervalMs: 1,
    now: () => clock,
    sleep: async () => void (clock += 5 * 60 * 1000),
    logger: { warn() {}, info() {} },
    fetchImpl: async (input) => {
      const query = new URL(String(input)).searchParams;
      if (query.get('oddsAvailable') !== 'true' || query.has('oddID')) return Response.json({ data: [] });
      poll += 1;
      return Response.json({ data: [replies[Math.min(poll, 1)]] });
    },
  });
  assert.ok(poll >= 1, 'both replies were read');
  const { currentOffers } = repositories.providerOffers as unknown as { currentOffers: Map<string, Offer> };
  assert.deepEqual([...currentOffers.values()].map((offer) => offer.over_odds), [-135]);
});

test('skipped prices of the game-line and player-prop fetches are added up per book', () => {
  const none = createEmptyLineDrops();
  const sample = { book: 'fanduel', oddId: 'x', keptTime: '', keptLine: 1, skippedTime: '', skippedLine: 2 };
  const merged = mergeLineDrops(
    { ...none, olderByBook: { fanduel: 2, betmgm: 1 } },
    { ...none, olderByBook: { fanduel: 3 }, olderSamples: [sample, sample] },
  );
  assert.equal(
    mergeLineDrops(merged, { ...none, olderSamples: [sample, sample] }).olderSamples?.length,
    3,
  );
  assert.deepEqual(merged.olderByBook, { fanduel: 5, betmgm: 1 });
  assert.equal('olderByBook' in mergeLineDrops(none, none), false);
});

test('games not seen for a day are forgotten', () => {
  let clock = Date.parse(at('10:00'));
  const memory = new BookTimeMemory(() => clock);
  const refused = (game: string, time: string) =>
    memory.newerThan(game, 'p', { bookTime: at(time), line: null, poll: String(clock) }) !== null;
  assert.equal(refused('old', '09:00'), false);
  assert.equal(refused('old', '08:00'), true);
  clock += 25 * 60 * 60 * 1000;
  assert.equal(refused('new', '09:00'), false);
  assert.equal(refused('old', '07:00'), false);
});
