/**
 * Reads what a saved line or hedge update says, for its card.
 *
 * Only the numbers saved with the update are used, and they must belong to the pick as it was
 * posted. Anything missing or contradicted means no card: the saved words are posted instead.
 */
import type { AlertPrice, OfficialPickView, PickAlertView } from '@unit-talk/presentation-cards';
import {
  bookName,
  gameTimeLabel,
  readStartsAt,
  finiteMetric,
  inHundred,
  knownText,
  lineMoveWords,
  showQuote,
  steamAdvice,
  steamWords,
  type BookQuote,
  type PublishedPickPosition,
} from '@unit-talk/domain';

type Json = Record<string, unknown>;
type Body<T> = T extends unknown ? Omit<T, 'pick'> : never;
/** The card's contents without the pick, which the worker reads from the posted pick itself. */
export type AlertBody = Body<PickAlertView>;

const record = (value: unknown): Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Json) : {};
const count = (value: unknown): value is number => finiteMetric(value) && Number.isInteger(value) && value > 0;

const MARKETS: Readonly<Record<string, OfficialPickView['market']>> = {
  total: 'game-total',
  spread: 'spread',
  moneyline: 'moneyline',
  player_prop: 'player-prop',
};

/** The pick an update is about, or null when the update was saved without its numbers. */
export function alertPickId(body: Json): string | null {
  return knownText(record(body['details'])['pickId']) ?? null;
}

/** Null when the card could not say exactly what the saved update says. */
export function readAlert(body: Json, pick: OfficialPickView): AlertBody | null {
  const details = record(body['details']),
    title = knownText(body['title']),
    text = knownText(body['text']);
  const position = record(details['position']) as unknown as PublishedPickPosition;
  if (
    !title ||
    !text ||
    pick.period ||
    MARKETS[position.marketType] !== pick.market ||
    position.odds !== pick.odds ||
    (position.marketType !== 'moneyline' && position.line !== pick.line) ||
    (pick.side && position.side !== pick.side)
  )
    return null;
  const starts = gameTimeLabel(readStartsAt(body));
  const said = { starts, altText: `${title}. ${text.replace(/\s*\n\s*/gu, ' ')} Pick by ${pick.capper}.${starts ? ` Game starts ${starts}.` : ''}` };

  /** The book's price behind the words, found by the words, so the two cannot disagree. */
  const priced = (list: unknown, from: PublishedPickPosition, said: unknown, book: unknown): AlertPrice | null => {
    // The database drops empty fields when it saves the numbers, so a moneyline has no line at all.
    const rows = (Array.isArray(list) ? (list as BookQuote[]) : []).map((row) =>
      position.marketType === 'moneyline' && row ? { ...row, line: row.line ?? null } : row,
    );
    const quote = rows.find(
      (row) =>
        finiteMetric(row?.odds) &&
        (row.line === null || finiteMetric(row.line)) &&
        bookName(row.bookmakerKey) === book &&
        showQuote(from, row) === said,
    );
    return quote ? { line: quote.line, odds: quote.odds, book: bookName(quote.bookmakerKey) } : null;
  };

  if (details['alert'] === 'hedge') {
    const hedge = record(details['hedge']);
    const otherSide = { ...position, side: position.side === 'over' ? ('under' as const) : ('over' as const) };
    const other = priced(details['otherQuotes'], otherSide, hedge['other'], hedge['book']);
    if (!other || !finiteMetric(hedge['cost'])) return null;
    if (hedge['state'] === 'covered') {
      const { against, ahead } = hedge;
      return finiteMetric(against) && against > 0 && count(ahead)
        ? { alert: 'covered', ...said, other, against, ahead, push: hedge['push'] === true }
        : null;
    }
    const wins = Array.isArray(hedge['wins']) ? (hedge['wins'] as unknown[]) : [];
    const [first, last] = [wins[0], wins.at(-1)];
    if (hedge['state'] !== 'both' || !finiteMetric(first) || !finiteMetric(last) || !finiteMetric(hedge['chance'])) return null;
    return { alert: 'both', ...said, other, wins: [first, last], chance: inHundred(hedge['chance']) };
  }

  if (details['alert'] === 'past-limit') {
    const status = record(details['goodDownTo']),
      now = priced(details['quotes'], position, status['best'], status['book']),
      limit = knownText(status['limit']);
    return now && limit && count(status['books'])
      ? { alert: 'late', ...said, now, books: status['books'], costs: null, limit, fair: null, needed: 0 }
      : null;
  }

  if (details['alert'] === 'moved') {
    const move = record(details['move']),
      { direction, by, books } = move,
      limit = knownText(move['insideLimit']),
      now = priced(details['quotes'], position, move['now'], move['book']);
    if (!now || !count(books) || !finiteMetric(by) || (direction !== 'harder' && direction !== 'easier')) return null;
    const words = { why: lineMoveWords.why(by), out: limit ? lineMoveWords.inside(limit) : lineMoveWords.out[direction] };
    return { alert: 'moved', ...said, now, books, words };
  }

  if (details['alert'] === 'steam') {
    const steam = record(details['steam']),
      { direction, books, moved } = steam,
      insideLimit = knownText(steam['insideLimit']),
      now = priced(details['quotes'], position, steam['now'], steam['book']);
    if (!now || !count(books) || !Array.isArray(moved) || moved.length === 0 || (direction !== 'with' && direction !== 'against')) return null;
    return { alert: 'steam', altText, now, books, words: { why: steamWords.why(moved.length, direction), out: steamAdvice({ direction, ...(insideLimit ? { insideLimit } : {}) }) } };
  }

  const playable = record(details['playable']),
    state = details['alert'],
    { change, fair, needed, books, breakEven } = playable;
  const now = priced(details['quotes'], position, playable['now'], playable['book']);
  if ((state !== 'late' && state !== 'turned') || playable['state'] !== state || !now || !count(books) || !finiteMetric(needed)) return null;
  return {
    alert: state,
    ...said,
    now,
    books,
    costs: finiteMetric(change) ? inHundred(change) : null,
    fair: finiteMetric(fair) ? inHundred(fair) : null,
    needed: inHundred(needed),
    breakEven: finiteMetric(breakEven) ? inHundred(breakEven) : null,
    pastResults: playable['pastResults'] === true,
  };
}
