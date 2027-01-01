/**
 * WORK-2026122996: compare each open, published pick with what books offer now, and save one
 * update when it is no longer worth betting. Saving is all this does: the worker sends it later, behind the
 * pick-notice switches, and the database refuses a pick that was never delivered to members.
 */
import { hedgeUpdatesControl } from '@unit-talk/contracts';
import type { RepositoryBundle } from '@unit-talk/db';
import {
  BOOKS_TOGETHER_TEXT, booksMovedTogether, currentQuotes, evaluateGoodDownTo, evaluatePickHedge, evaluatePickMove, evaluatePickPlayable, confirmSteam, firstSteam, LINE_UPDATE_BOOKS, pastGoodDownToText, pickHedgeText, pickMoveText, pickPlayableText, pickSteam, pickSteamText, readGoodDownTo, showQuote, STEAM_WINDOW_MS,
  type Steam, type BookQuote, type CurrentBookOffer,
} from '@unit-talk/domain';
import { resolvePickFeedPosition } from './clv-service.js';

const PAGE = 200;
/** An update not sent within this time is dropped, not posted late. */
const EXPIRES_AFTER_MS = 15 * 60_000;

type Repositories = Pick<
  RepositoryBundle,
  'picks' | 'outbox' | 'providerOffers' | 'participants' | 'events' | 'eventParticipants' | 'pickNotices' | 'killSwitch'
>;

/** What earlier passes saw. Kept by the caller, in memory only. */
export interface PickLineMemory {
  /** An update waiting for a second reading: when it was first seen, and whether books moved together then. */
  waiting: Map<string, { at: string; together: boolean }>;
  /** Each pick's readings of the last 21 minutes, oldest first. Books that move together don't all move in one. */
  prices: Map<string, PickReading[]>;
  /** Steam waiting for a second reading, with the prices from before it. */
  steam: Map<string, { at: string; from: PickReading; steam: Steam }>;
}
interface PickReading { at: string; quotes: BookQuote[]; offers: CurrentBookOffer[] }
export const newPickLineMemory = (): PickLineMemory => ({ waiting: new Map(), prices: new Map(), steam: new Map() });

export interface PickLineUpdateResult {
  open: number;
  compared: number;
  saved: number;
  failed: number;
}

export async function runPickLineUpdates(
  repositories: Repositories,
  options: {
    now?: Date;
    logger?: Pick<Console, 'error'>;
    /**
     * With it, an update is saved only when a newer price says the same: about a third of moves
     * come back before the game.
     */
    memory?: PickLineMemory;
    /** How much newer the second price must be. 0 when not set: any newer price. */
    confirmAfterMs?: number;
    /** Also looks for a hedge worth its fees on the other side. Off unless true. */
    hedges?: boolean;
    /** Also says when several books moved together and nothing stronger applies. Off unless true. Needs `memory`. */
    steam?: boolean;
  } = {},
): Promise<PickLineUpdateResult> {
  const now = options.now ?? new Date();
  const result: PickLineUpdateResult = { open: 0, compared: 0, saved: 0, failed: 0 };
  const next = newPickLineMemory();
  const { pickNotices, providerOffers } = repositories;
  if (!pickNotices || !providerOffers.listCurrentMarketOffers) return result;
  // Without a readable, open switch members are not shown hedges, so a hedge must not take the line update's place.
  const hedgesShown = options.hedges === true
    && (await repositories.killSwitch?.isKilled(hedgeUpdatesControl).catch(() => true)) === false;

  for (let offset = 0; ; offset += PAGE) {
    const picks = await repositories.picks.listByLifecycleStates(['posted'], PAGE, offset);
    for (const pick of picks) {
      if ((pick.metadata as Record<string, unknown> | null)?.['distributionMode'] === 'track-only') continue;
      try {
        if (!(await repositories.outbox.listByPickId(pick.id)).some((row) => row.status === 'sent')) continue;
        result.open += 1;
        const feed = await resolvePickFeedPosition(pick, repositories);
        const startsAt = Date.parse(feed?.startsAt ?? '');
        // No known start, or already started: in-play prices say nothing about a pre-game pick.
        if (!feed || !(startsAt > now.getTime())) continue;
        result.compared += 1;
        const offers = (await providerOffers.listCurrentMarketOffers({ ...feed, bookmakerKeys: LINE_UPDATE_BOOKS })).map((row) => ({
          bookmakerKey: row.bookmaker_key ?? null,
          line: row.line === null ? null : Number(row.line),
          overOdds: row.over_odds ?? null,
          underOdds: row.under_odds ?? null,
          observedAt: row.snapshot_at ?? null,
        }));
        const expiresAt = new Date(Math.min(now.getTime() + EXPIRES_AFTER_MS, startsAt)).toISOString();
        const market = { sport: pick.sport_id, providerMarketKey: feed.providerMarketKey };
        const quotes = currentQuotes(feed.position, offers, now);
        // What each book offered on both sides when this was decided. It can't be rebuilt later.
        const numbers = {
          pickId: pick.id,
          // The sending step drops the update once this game has started.
          eventId: feed.providerEventId,
          startsAt: feed.startsAt,
          position: feed.position, quotes,
          otherQuotes: currentQuotes({ ...feed.position, side: feed.position.side === 'over' ? 'under' : 'over' }, offers, now),
        };
        // Only prices for the pick's own side count as a reading. The other side can update alone.
        const newest = quotes.reduce((latest, quote) => (quote.observedAt > latest ? quote.observedAt : latest), '');
        const reading: PickReading = { at: newest, quotes, offers };
        const earlier = (options.memory?.prices.get(pick.id) ?? [])
          .filter((seen) => Date.parse(newest) - Date.parse(seen.at) <= STEAM_WINDOW_MS);
        next.prices.set(pick.id, newest && newest > (earlier.at(-1)?.at ?? '') ? [...earlier, reading] : earlier);
        // Compared with each of them, newest first: a number that left and came back would hide the move otherwise.
        const older = earlier.filter((seen) => seen.at < newest).reverse();
        const limit = readGoodDownTo(feed.position, pick.metadata);
        const goodDownTo = limit ? evaluateGoodDownTo(feed.position, limit, offers, now) : undefined;
        const playable = evaluatePickPlayable(feed.position, offers, now, market);
        // The capper's own limit decides when it is too late. The default is for picks without one.
        const state = goodDownTo?.state === 'past' ? 'past-limit' as const
          : playable.state === 'turned' || (playable.state === 'late' && !limit) ? playable.state : null;
        // The plain fact that the line moved, only when nothing above says more.
        const found = state ? null : evaluatePickMove(feed.position, offers, now, market);
        const move = found?.state === 'moved' && found.direction === 'harder' && goodDownTo?.state === 'within' && goodDownTo.best === found.now
          ? { ...found, insideLimit: goodDownTo.limit } : found;
        // Once for each ending, so a line that keeps moving does not keep posting.
        const ending = state === 'late' ? 'better' : state === 'turned' ? 'worse' : state;
        const hedge = options.hedges ? evaluatePickHedge(feed.position, offers, now, market) : null;
        if (hedge && hedge.state !== 'none') {
          const late = ending !== null && ending !== 'worse';
          const { title, text } = pickHedgeText(pick.selection, hedge, late);
          // Said once for a pick. Once members are shown hedges it takes the place of the plain line
          // update, which would tell them less. Until then the line update is saved as well.
          // Its key marks it as a hedge. The kind stays `line`, which the database already allows.
          if (await pickNotices.recordUpdate({
            key: `${pick.id}:line:hedge`, kind: 'line', pickId: pick.id,
            title, text, expiresAt,
            details: { alert: 'hedge', ...numbers, hedge, late },
          })) result.saved += 1;
          if (hedgesShown) continue;
        }
        if (!state) {
          const steamKey = `${pick.id}:line:steam`;
          const pending = options.steam ? options.memory?.steam.get(steamKey) : undefined;
          const found = options.steam ? firstSteam({ ...market, marketType: feed.position.marketType }, pending ? [pending.from] : older, { offers, at: now }) : null;
          // Counts only books that moved both times, so the words stay true of every book they count.
          const steam = found && (pending ? confirmSteam(pending.steam, found.steam) : found.steam);
          const said = steam && pickSteam(feed.position, steam, quotes, market, goodDownTo?.state === 'within' ? goodDownTo : undefined);
          if (said) {
            const seen = pending ?? { at: newest, ...found };
            // The move must still be there at a later price, like every other line update.
            if (!(newest > seen.at && Date.parse(newest) - Date.parse(seen.at) >= (options.confirmAfterMs ?? 0))) {
              next.steam.set(steamKey, seen);
              continue;
            }
            if (await pickNotices.recordUpdate({
              key: `${steamKey}-${said.direction}`, kind: 'line', pickId: pick.id, ...pickSteamText(pick.selection, said), expiresAt,
              details: { alert: 'steam', ...numbers, steam: { ...said, size: steam.size } },
            })) {
              result.saved += 1;
              continue;
            }
          }
          if (move?.state !== 'moved') continue;
          const key = `${pick.id}:line:moved-${move.direction}`;
          const waiting = options.memory?.waiting.get(key) ?? { at: newest, together: false };
          next.waiting.set(key, waiting);
          if (options.memory && !(newest > waiting.at && Date.parse(newest) - Date.parse(waiting.at) >= (options.confirmAfterMs ?? 0))) continue;
          if (await pickNotices.recordUpdate({
            key, kind: 'line', pickId: pick.id, ...pickMoveText(pick.selection, move), expiresAt, details: { alert: 'moved', ...numbers, move },
          })) result.saved += 1;
          continue;
        }
        const key = `${pick.id}:line:${ending}`;
        const waiting = options.memory?.waiting.get(key) ?? {
          at: newest,
          together: older.some((seen) =>
            booksMovedTogether(feed.position, seen.quotes, quotes, state === 'turned' ? 'turned' : 'late', market)),
        };
        next.waiting.set(key, waiting);
        // The same price read twice is still one reading.
        if (options.memory && !(newest > waiting.at && Date.parse(newest) - Date.parse(waiting.at) >= (options.confirmAfterMs ?? 0))) continue;
        const said = state === 'past-limit' ? pastGoodDownToText(pick.selection, goodDownTo as Parameters<typeof pastGoodDownToText>[1], showQuote(feed.position, feed.position))
          : pickPlayableText(pick.selection, playable as Parameters<typeof pickPlayableText>[1], waiting.together);
        const saved = await pickNotices.recordUpdate({
          key, kind: 'line', pickId: pick.id, title: said.title, expiresAt,
          text: state === 'past-limit' && waiting.together ? `${said.text}\n${BOOKS_TOGETHER_TEXT}.` : said.text,
          details: { alert: state, ...numbers, playable, ...(limit ? { limit, goodDownTo } : {}), together: waiting.together },
        });
        if (saved) result.saved += 1;
      } catch (error) {
        result.failed += 1;
        options.logger?.error(JSON.stringify({
          service: 'pick-line-updates', event: 'pick.failed', pickId: pick.id,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    if (picks.length < PAGE) break;
  }
  if (options.memory) Object.assign(options.memory, next);
  return result;
}
