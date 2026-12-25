import { LEAGUES, type LeagueSetup } from './leagues.js';
import type { Quote } from './types.js';

/** Pick'em apps with fixed payouts. Their "price" says nothing about the chance. */
const PICKEM = new Set(['prizepicks', 'underdog', 'sleeper', 'fliff', 'unknown']);
/**
 * bet365's closing price is usually its last update before the start, while the
 * other books keep updating after it. It was also the least accurate at the close.
 * Its "close" may be from another moment, so it is neither averaged nor bet.
 */
const OTHER_MOMENT = new Set(['bet365']);
/** Their last quote may have had no money behind it, so it may inform a price but is never bet. */
export const EXCHANGES = new Set(['kalshi', 'polymarket', 'novig', 'prophetexchange', 'sporttrade']);

export interface PlayerLine {
  id: string;
  team: string | null;
  seconds: number;
  stats: Record<string, number>;
}

/** [book, line, over, under, minutes from the last update to the start (negative: updated after it)] */
export type BookPrice = [string, number, number | null, number | null, (number | null)?];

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

/** Keeps what the models need from one finished SGO game. Null when it has no start time or was cancelled. */
export function toGameRecord(event: Json, league: LeagueSetup = LEAGUES.NBA): GameRecord | null {
  const status = child(event, 'status');
  const startsAt = Date.parse(String(status['startsAt'])) / 1000;
  const eventId = text(event['eventID']);
  if (!eventId || !Number.isFinite(startsAt) || status['cancelled'] === true) return null;
  const date = new Date(startsAt * 1000).toISOString();
  if (league.skip.some(([from, to]) => date >= from && date < to)) return null;
  const listed = child(event, 'players');
  const results = child(child(event, 'results'), 'game');
  const players: PlayerLine[] = [];
  for (const id of Object.keys(listed)) {
    const line = child(results, id);
    const seconds = !league.hasPlayingTime ? (Object.keys(line).length > 0 ? 3600 : 0)
      : number(line['secondsPlayed']) ?? (number(line['minutesPlayed']) ?? 0) * 60;
    if (seconds <= 0) continue;
    const stats: Record<string, number> = {};
    const goalie = number(line['goalie_saves']) !== null;
    for (const market of league.markets) {
      // A stat the player has no part in is left out, not zero: skaters make no saves.
      const value = goalie && market !== 'goalie_saves' ? null : number(line[market]);
      if (value !== null) stats[market] = value;
      else if (league.id === 'NBA') stats[market] = 0;
    }
    players.push({ id, team: text(child(listed, id)['teamID']), seconds, stats });
  }

  const props = new Map<string, { player: string; market: string; over?: Json; under?: Json }>();
  for (const odd of Object.values(child(event, 'odds'))) {
    if (!isRecord(odd) || odd['betTypeID'] !== 'ou' || odd['periodID'] !== 'game') continue;
    const player = text(odd['playerID']);
    const market = text(odd['statID']);
    const side = odd['sideID'];
    if (!player || !market || !league.markets.includes(market) || (side !== 'over' && side !== 'under')) continue;
    const entry = props.get(`${player}|${market}`) ?? { player, market };
    entry[side] = odd;
    props.set(`${player}|${market}`, entry);
  }
  // A receiver without a catch may have no receiving line, but the settled prop says zero.
  for (const { player, market, over, under } of props.values()) {
    const line = players.find(({ id }) => id === player);
    const actual = number(over?.['score']) ?? number(under?.['score']);
    if (line && line.stats[market] === undefined && actual !== null) line.stats[market] = actual;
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
      open: bookPrices(over, under, 'open', startsAt),
      close: bookPrices(over, under, 'close', startsAt),
    })),
  };
}

function bookPrices(over: Json | undefined, under: Json | undefined, when: 'open' | 'close', startsAt: number): BookPrice[] {
  const overs = child(over, 'byBookmaker');
  const unders = child(under, 'byBookmaker');
  const prices: BookPrice[] = [];
  for (const book of new Set([...Object.keys(overs), ...Object.keys(unders)])) {
    if (PICKEM.has(book)) continue;
    const a = child(overs, book);
    const b = child(unders, book);
    const overLine = number(a[`${when}OverUnder`]);
    const underLine = number(b[`${when}OverUnder`]);
    const overOdds = overLine === null ? null : number(a[`${when}Odds`]);
    const underOdds = underLine === null ? null : number(b[`${when}Odds`]);
    if (overOdds === null && underOdds === null) continue;
    if (overOdds !== null && underOdds !== null && overLine !== underLine) continue;
    const line = (overOdds !== null ? overLine : underLine)!;
    if (when === 'open') { prices.push([book, line, overOdds, underOdds]); continue; }
    const updated = Date.parse(String((overOdds !== null ? a : b)['lastUpdatedAt']));
    prices.push([book, line, overOdds, underOdds, Number.isFinite(updated) ? Math.round((startsAt - updated / 1000) / 60) : null]);
  }
  return prices;
}

export const comparable = (prices: readonly BookPrice[]): BookPrice[] => prices.filter(([book]) => !OTHER_MOMENT.has(book));

/** Sportsbook prices only. */
export const toQuotes = (prices: readonly BookPrice[], at: number): Quote[] =>
  prices.filter(([book]) => !EXCHANGES.has(book)).map(([book, line, over, under]) => ({ book, line, over, under, at }));
