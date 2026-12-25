import type { Quote } from './types.js';

export const NBA_MARKETS = ['points', 'rebounds', 'assists', 'threePointersMade'] as const;

/**
 * Not sportsbooks: pick'em apps with fixed payouts, and exchanges whose last
 * quote may have had no money behind it. Neither gives a price a member could
 * have bet at a book.
 */
const NOT_SPORTSBOOKS = new Set(['prizepicks', 'underdog', 'sleeper', 'fliff', 'kalshi', 'polymarket', 'novig', 'prophetexchange', 'unknown']);

export interface PlayerLine {
  id: string;
  team: string | null;
  seconds: number;
  stats: Record<string, number>;
}

/** [book, line, over, under] */
export type BookPrice = [string, number, number | null, number | null];

export interface PropRecord {
  player: string;
  market: string;
  actual: number | null;
  open: BookPrice[];
  close: BookPrice[];
}

export interface GameRecord {
  eventId: string;
  startsAt: number;
  home: string | null;
  away: string | null;
  players: PlayerLine[];
  props: PropRecord[];
}

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const child = (value: unknown, key: string): Json => (isRecord(value) && isRecord(value[key]) ? value[key] : {});
const number = (value: unknown): number | null =>
  value !== null && value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

/** Keeps what the NBA models need from one finished SGO game. Null when it has no start time or was cancelled. */
export function toGameRecord(event: Json): GameRecord | null {
  const status = child(event, 'status');
  const startsAt = Date.parse(String(status['startsAt'])) / 1000;
  const eventId = text(event['eventID']);
  if (!eventId || !Number.isFinite(startsAt) || status['cancelled'] === true) return null;
  const listed = child(event, 'players');
  const results = child(child(event, 'results'), 'game');
  const players: PlayerLine[] = [];
  for (const id of Object.keys(listed)) {
    const line = child(results, id);
    const seconds = number(line['secondsPlayed']) ?? (number(line['minutesPlayed']) ?? 0) * 60;
    if (seconds <= 0) continue;
    const stats: Record<string, number> = {};
    for (const market of NBA_MARKETS) stats[market] = number(line[market]) ?? 0;
    players.push({ id, team: text(child(listed, id)['teamID']), seconds, stats });
  }

  const props = new Map<string, { player: string; market: string; over?: Json; under?: Json }>();
  for (const odd of Object.values(child(event, 'odds'))) {
    if (!isRecord(odd) || odd['betTypeID'] !== 'ou' || odd['periodID'] !== 'game') continue;
    const player = text(odd['playerID']);
    const market = text(odd['statID']);
    const side = odd['sideID'];
    if (!player || !market || !(NBA_MARKETS as readonly string[]).includes(market) || (side !== 'over' && side !== 'under')) continue;
    const entry = props.get(`${player}|${market}`) ?? { player, market };
    entry[side] = odd;
    props.set(`${player}|${market}`, entry);
  }
  return {
    eventId,
    startsAt,
    home: text(child(child(event, 'teams'), 'home')['teamID']),
    away: text(child(child(event, 'teams'), 'away')['teamID']),
    players,
    props: [...props.values()].map(({ player, market, over, under }) => ({
      player,
      market,
      actual: number(over?.['score']) ?? number(under?.['score']),
      open: bookPrices(over, under, 'open'),
      close: bookPrices(over, under, 'close'),
    })),
  };
}

function bookPrices(over: Json | undefined, under: Json | undefined, when: 'open' | 'close'): BookPrice[] {
  const overs = child(over, 'byBookmaker');
  const unders = child(under, 'byBookmaker');
  const prices: BookPrice[] = [];
  for (const book of new Set([...Object.keys(overs), ...Object.keys(unders)])) {
    if (NOT_SPORTSBOOKS.has(book)) continue;
    const a = child(overs, book);
    const b = child(unders, book);
    const overLine = number(a[`${when}OverUnder`]);
    const underLine = number(b[`${when}OverUnder`]);
    const overOdds = overLine === null ? null : number(a[`${when}Odds`]);
    const underOdds = underLine === null ? null : number(b[`${when}Odds`]);
    if (overOdds === null && underOdds === null) continue;
    if (overOdds !== null && underOdds !== null && overLine !== underLine) continue;
    prices.push([book, (overOdds !== null ? overLine : underLine)!, overOdds, underOdds]);
  }
  return prices;
}

export const toQuotes = (prices: readonly BookPrice[], at: number): Quote[] =>
  prices.map(([book, line, over, under]) => ({ book, line, over, under, at }));
