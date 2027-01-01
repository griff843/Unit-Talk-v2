/**
 * Counts steam on any bet: several books moving it together shortly before a game.
 *
 * It only saves what it saw, in alert_detections, so the rule can be judged on live prices before
 * any member sees an alert. Nothing here posts, and no sender reads these rows.
 */
import { createHash } from 'node:crypto';
import type { CurrentGameOffer, RepositoryBundle } from '@unit-talk/db';
import { confirmSteam, firstSteam, LINE_UPDATE_BOOKS, STEAM_WINDOW_MS, type CurrentBookOffer, type Steam, type SteamMarket } from '@unit-talk/domain';
import { resolvePickFeedPosition } from './clv-service.js';

/** Most moves come in the last two hours. Further out, books move one at a time. */
const BEFORE_START_MS = 3 * 3_600_000;
const SPORTS = ['NBA', 'NCAAB', 'NFL', 'NCAAF', 'NHL'] as const;
/** A full collector round and the time it takes to save. */
const READ_BACK_MS = 12 * 60_000;
const PICK_PAGE = 200;

type Repositories = Pick<
  RepositoryBundle,
  'picks' | 'providerOffers' | 'participants' | 'events' | 'eventParticipants' | 'alertDetections'
>;

interface Reading { at: string; bets: Map<string, CurrentBookOffer[]> }
/** Steam seen once, waiting for a later price that still shows it. */
interface Pending { at: string; from: { at: string; offers: CurrentBookOffer[] }; steam: Steam }

export interface MarketSteamMemory {
  /** Each game's readings of the last 21 minutes, oldest first. */
  readings: Map<string, Reading[]>;
  pending: Map<string, Pending>;
}
export const newMarketSteamMemory = (): MarketSteamMemory => ({ readings: new Map(), pending: new Map() });

export interface MarketSteamResult { games: number; seen: number; saved: number }

interface Found { bet: string; market: SteamMarket; player: string | null; steam: Steam; pending: Pending }

export async function runMarketSteamCount(
  repositories: Repositories,
  options: { memory: MarketSteamMemory; now?: Date; logger?: Pick<Console, 'info'> },
): Promise<MarketSteamResult> {
  const now = options.now ?? new Date();
  const { memory } = options;
  const result: MarketSteamResult = { games: 0, seen: 0, saved: 0 };
  const list = repositories.providerOffers.listCurrentGameOffers?.bind(repositories.providerOffers);
  if (!list) return result;

  const games = new Map<string, { id: string; sport: string; startsAt: number }>();
  for (const sport of SPORTS) {
    for (const event of await repositories.events.listUpcoming(sport, 1)) {
      const startsAt = Date.parse(String((event.metadata as Record<string, unknown> | null)?.['starts_at'] ?? ''));
      const wait = startsAt - now.getTime();
      if (event.external_id && wait > 0 && wait <= BEFORE_START_MS) games.set(event.external_id, { id: event.id, sport, startsAt });
    }
  }
  for (const key of memory.readings.keys()) if (!games.has(key)) memory.readings.delete(key);
  for (const key of memory.pending.keys()) if (!games.has(key.split('|')[0]!)) memory.pending.delete(key);
  result.games = games.size;
  if (games.size === 0) return result;

  const rows = await list({
    providerKey: 'sgo', providerEventIds: [...games.keys()], bookmakerKeys: LINE_UPDATE_BOOKS,
    since: new Date(now.getTime() - READ_BACK_MS).toISOString(),
  });
  const byGame = new Map<string, CurrentGameOffer[]>();
  for (const row of rows) {
    const game = row.provider_event_id ?? '';
    byGame.set(game, [...(byGame.get(game) ?? []), row]);
  }

  const confirmed: Array<Found & { game: string }> = [];
  for (const [game, offers] of byGame) {
    const at = offers.reduce((latest, offer) => ((offer.snapshot_at ?? '') > latest ? offer.snapshot_at! : latest), '');
    const earlier = (memory.readings.get(game) ?? []).filter((seen) => Date.parse(at) - Date.parse(seen.at) <= STEAM_WINDOW_MS);
    if (!at || at <= (earlier.at(-1)?.at ?? '')) continue;
    const reading: Reading = { at, bets: groupBets(offers) };
    memory.readings.set(game, [...earlier, reading]);
    if (earlier.length === 0) continue;
    for (const [bet, current] of reading.bets) {
      const [key, player] = bet.split('|') as [string, string];
      const market = steamMarket(games.get(game)!.sport, key, player);
      if (!market) continue;
      const id = `${game}|${bet}`;
      const waiting = memory.pending.get(id);
      const older = waiting ? [waiting.from] : earlier.flatMap((seen) => {
        const was = seen.bets.get(bet);
        return was ? [{ at: seen.at, offers: was }] : [];
      }).reverse();
      const found = firstSteam(market, older, { offers: current, at: now });
      const steam = found && (waiting ? confirmSteam(waiting.steam, found.steam) : found.steam);
      if (!found || !steam) { memory.pending.delete(id); continue; }
      const pending = waiting ?? { at, from: found.from, steam };
      if (!waiting) { memory.pending.set(id, pending); result.seen += 1; continue; }
      memory.pending.delete(id);
      confirmed.push({ game, bet, market, player: player || null, steam, pending });
    }
  }
  if (confirmed.length === 0) return result;

  const picked = await pickedBets(repositories);
  // News about one player moves every bet on them, so a player counts once in a game. So does the game itself.
  const groups = new Map<string, typeof confirmed>();
  for (const found of confirmed) {
    const group = `${found.game}|${found.player ?? 'game'}`;
    groups.set(group, [...(groups.get(group) ?? []), found]);
  }
  for (const [group, found] of groups) {
    const best = [...found].sort((left, right) =>
      (right.steam.open?.edge ?? -1) - (left.steam.open?.edge ?? -1) || right.steam.size - left.steam.size || left.bet.localeCompare(right.bet))[0]!;
    const at = memory.readings.get(best.game)!.at(-1)!.at;
    // Saved once with a number left to take and once without, because those are different answers.
    const key = `market-steam/v1|${group}|${best.steam.open ? 'open' : 'gone'}`;
    const mover = best.steam.moved[0]!;
    const numberOf = (offers: readonly CurrentBookOffer[]) => {
      const row = offers.find((offer) => offer.bookmakerKey === mover)!;
      return row.line ?? (best.steam.side === 'over' ? row.overOdds! : row.underOdds!);
    };
    const [oldLine, newLine] = [
      numberOf(best.pending.from.offers),
      numberOf(memory.readings.get(best.game)!.at(-1)!.bets.get(best.bet)!),
    ];
    const change = Math.round((newLine - oldLine) * 1e4) / 1e4;
    const saved = await repositories.alertDetections.saveDetection({
      idempotencyKey: createHash('sha256').update(key).digest('hex').slice(0, 32),
      eventId: games.get(best.game)!.id, participantId: best.player, marketKey: best.market.providerMarketKey,
      bookmakerKey: mover, baselineSnapshotAt: best.pending.from.at, currentSnapshotAt: at,
      oldLine, newLine, lineChange: change, lineChangeAbs: Math.abs(change),
      timeElapsedMinutes: Math.round((Date.parse(at) - Date.parse(best.pending.from.at)) / 600) / 100,
      direction: best.steam.side === 'over' ? 'up' : 'down', marketType: best.market.marketType,
      // `watch` is never sent by the old sender, and a row marked as steam would be.
      tier: 'watch', steamDetected: false,
      metadata: {
        kind: 'market-steam', rule: 'steam/v1', silent: true, sport: best.market.sport, side: best.steam.side,
        moved: best.steam.moved, books: best.steam.books, size: best.steam.size,
        open: best.steam.open, openWhenFirstSeen: best.pending.steam.open, firstSeenAt: best.pending.at,
        startsAt: new Date(games.get(best.game)!.startsAt).toISOString(),
        sameMove: found.length, onPick: found.some((one) => picked.has(`${one.game}|${one.bet}`)),
        before: best.pending.from.offers, after: memory.readings.get(best.game)!.at(-1)!.bets.get(best.bet),
      },
    });
    if (saved) result.saved += 1;
  }
  options.logger?.info(JSON.stringify({ service: 'market-steam', event: 'pass.saved', ...result }));
  return result;
}

function groupBets(offers: readonly CurrentGameOffer[]): Map<string, CurrentBookOffer[]> {
  const bets = new Map<string, CurrentBookOffer[]>();
  for (const row of offers) {
    const bet = `${row.provider_market_key}|${row.provider_participant_id ?? ''}`;
    bets.set(bet, [...(bets.get(bet) ?? []), {
      bookmakerKey: row.bookmaker_key ?? null, line: row.line === null ? null : Number(row.line),
      overOdds: row.over_odds ?? null, underOdds: row.under_odds ?? null, observedAt: row.snapshot_at ?? null,
    }]);
  }
  return bets;
}

function steamMarket(sport: string, providerMarketKey: string, player: string): SteamMarket | null {
  const marketType = player ? (providerMarketKey.endsWith('-ou') ? 'player_prop' as const : null)
    : ({ 'points-all-game-sp': 'spread', 'points-all-game-ou': 'total', 'points-all-game-ml': 'moneyline' } as const)[providerMarketKey] ?? null;
  return marketType && { sport, providerMarketKey, marketType };
}

/** Bets that members already follow as a published pick. Their steam belongs to the pick's own updates. */
async function pickedBets(repositories: Repositories): Promise<Set<string>> {
  const bets = new Set<string>();
  for (let offset = 0; ; offset += PICK_PAGE) {
    const picks = await repositories.picks.listByLifecycleStates(['posted'], PICK_PAGE, offset);
    for (const pick of picks) {
      if ((pick.metadata as Record<string, unknown> | null)?.['distributionMode'] === 'track-only') continue;
      const feed = await resolvePickFeedPosition(pick, repositories);
      if (feed) bets.add(`${feed.providerEventId}|${feed.providerMarketKey}|${feed.providerParticipantId ?? ''}`);
    }
    if (picks.length < PICK_PAGE) return bets;
  }
}
