import assert from 'node:assert/strict';
import test from 'node:test';
import { currentQuotes, type CurrentBookOffer, type PublishedPickPosition } from './pick-line-update.js';
import { confirmSteam, findSteam, pickSteam, pickSteamText, type SteamMarket } from './steam.js';

const now = new Date('2026-12-31T22:00:00Z');
type Row = [book: string, line: number | null, over?: number | undefined, under?: number | null | undefined];
const at = (...rows: Row[]): CurrentBookOffer[] => rows.map(([bookmakerKey, line, overOdds = -110, underOdds = -110]) => ({
  bookmakerKey, line, overOdds, underOdds, observedAt: now.toISOString() }));
const points: SteamMarket = { sport: 'NBA', providerMarketKey: 'points-all-game-ou', marketType: 'player_prop' };
const find = (before: CurrentBookOffer[], after: CurrentBookOffer[], market = points) =>
  findSteam(market, { offers: before, at: now }, { offers: after, at: now });
const four = at(['draftkings', 20.5], ['fanduel', 20.5], ['fanatics', 20.5], ['bovada', 20.5]);

test('steam is three or more books making the same real move, with none going the other way', () => {
  const over = find(four, at(['draftkings', 22.5], ['fanduel', 22.5], ['fanatics', 21.5, -125, -105], ['bovada', 20.5]))!;
  assert.deepEqual([over.side, over.moved, over.books], ['over', ['draftkings', 'fanatics', 'fanduel'], 4]);
  assert.deepEqual([over.open?.bookmakerKey, over.open?.line, over.open?.odds], ['bovada', 20.5, -110], 'the book that is behind');
  assert.ok(over.open!.edge > 0.03 && over.size > 0.03);
  const under = find(four, at(['draftkings', 18.5], ['fanduel', 18.5], ['fanatics', 18.5], ['bovada', 18.5]))!;
  assert.deepEqual([under.side, under.moved.length, under.open], ['under', 4, null], 'every book moved, so nothing is left');
  assert.equal(find(four, at(['draftkings', 22.5], ['fanduel', 22.5], ['fanatics', 20.5], ['bovada', 20.5])), null, 'two books');
  assert.equal(find(four, at(['draftkings', 22.5], ['fanduel', 22.5], ['fanatics', 22.5], ['bovada', 18.5])), null, 'one went the other way');
  assert.equal(find(four, at(['draftkings', 21.5, 120, -150], ['fanduel', 21.5, 120, -150], ['fanatics', 21.5, 120, -150])), null, 'the price paid for the line');
  assert.equal(find(four.slice(0, 2), at(['draftkings', 22.5], ['fanduel', 22.5], ['fanatics', 22.5])), null, 'a book with no earlier price');
});

test('a price for one side only is never a book that moved or a number left to take', () => {
  const moved: Row[] = [['draftkings', 22.5], ['fanduel', 22.5], ['fanatics', 22.5]];
  assert.equal(find(four, at(...moved, ['bet365', 17.5, -110, null]))!.open, null);
  assert.equal(find(four, at(...moved.slice(0, 2), ['fanatics', 22.5, -110, null])), null);
  const stale = at(...moved).map((offer) => ({ ...offer, observedAt: '2026-12-31T21:40:00.000Z' }));
  assert.equal(find(four, stale), null, 'old prices are not a move');
});

test('a spread, a total and a moneyline are read from the home team or the over', () => {
  const sp = { sport: 'NBA', providerMarketKey: 'points-all-game-sp', marketType: 'spread' } as const;
  const books = (line: number | null, over?: number, under?: number) => at(...(['draftkings', 'fanduel', 'pinnacle'] as const).map((book): Row => [book, line, over, under]));
  assert.equal(find(books(-3.5), books(-5.5), sp)!.side, 'over', 'the home team got stronger');
  assert.equal(find(books(3.5), books(5.5), sp)!.side, 'under');
  assert.equal(find(books(-3.5), books(-4), sp), null, 'half a point is not enough');
  assert.equal(find(books(220.5), books(223.5), { sport: 'NBA', providerMarketKey: 'points-all-game-ou', marketType: 'total' })!.side, 'over');
  assert.equal(find(books(null, -130, 110), books(null, -160, 135), { sport: 'NHL', providerMarketKey: 'points-all-game-ml', marketType: 'moneyline' })!.side, 'over');
  // Nobody has said what a yard or a goal is worth here, so a moved line is not judged.
  assert.equal(find(books(60.5), books(70.5), { sport: 'NFL', providerMarketKey: 'rushing_yards-all-game-ou', marketType: 'player_prop' }), null);
  assert.equal(find(books(5.5), books(6.5), { sport: 'NHL', providerMarketKey: 'points-all-game-ou', marketType: 'total' }), null);
});

test('on a pick it says which way the books went and the easiest number left, from the pick\'s own side', () => {
  const say = (position: PublishedPickPosition, before: CurrentBookOffer[], after: CurrentBookOffer[], market = points) =>
    pickSteam(position, find(before, after, market)!, currentQuotes(position, after, now), market)!;
  const after = at(['draftkings', 22.5], ['fanduel', 22.5], ['fanatics', 22.5], ['bovada', 20.5]);
  const over = say({ marketType: 'player_prop', side: 'over', line: 20.5, odds: -110 }, four, after);
  assert.deepEqual([over.direction, over.now, over.book, over.books], ['with', 'Over 20.5 at -110', 'Bovada', 4]);
  const under = say({ marketType: 'player_prop', side: 'under', line: 20.5, odds: -110 }, four, after);
  assert.deepEqual([under.direction, under.now], ['against', 'Under 22.5 at -110'], 'the under is easier now');
  // Away +3.5 while the home team went from -3.5 to -5.5: the books moved against us, and +5.5 is easier.
  const sp = { sport: 'NBA', providerMarketKey: 'points-all-game-sp', marketType: 'spread' } as const;
  const lines = (line: number) => at(['draftkings', line], ['fanduel', line], ['pinnacle', line]);
  const away = say({ marketType: 'spread', side: 'under', line: 3.5, odds: -110 }, lines(-3.5), [...lines(-5.5), ...at(['bovada', -3.5])], sp);
  assert.deepEqual([away.direction, away.now], ['against', '+5.5 at -110']);
  const { title, text } = pickSteamText('Tatum Over 20.5', over);
  assert.equal(title, 'Several books moved · Tatum Over 20.5');
  assert.equal(text, 'Posted: Over 20.5 at -110. Best of 4 books now: Over 20.5 at -110 (Bovada).\n'
    + "3 books moved towards our side within about 20 minutes. That can mean respected money or news. We can't tell which.\n"
    + "Haven't bet it? Check the price before you bet. It may be gone.");
  assert.doesNotMatch(text, /sharp/i);
});

test('a later price confirms steam only for the same side and the books that moved both times', () => {
  const later = { side: 'over' as const, moved: ['bovada', 'draftkings', 'fanduel', 'pinnacle'], books: 5, size: 0.04, open: null };
  assert.deepEqual(confirmSteam({ side: 'over', moved: ['draftkings', 'fanduel', 'pinnacle'] }, later), { ...later, moved: ['draftkings', 'fanduel', 'pinnacle'] });
  assert.equal(confirmSteam({ side: 'under', moved: later.moved }, later), null);
  assert.equal(confirmSteam({ side: 'over', moved: ['betmgm', 'draftkings', 'fanduel'] }, later), null);
});
