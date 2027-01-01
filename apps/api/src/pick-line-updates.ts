/**
 * WORK-2026122996: compare each open, published pick with what books offer now, and save one
 * update when it is no longer worth betting. Saving is all this does: the worker sends it later, behind the
 * pick-notice switches, and the database refuses a pick that was never delivered to members.
 */
import type { RepositoryBundle } from '@unit-talk/db';
import {
  evaluateGoodDownTo, evaluatePickHedge, evaluatePickPlayable, LINE_UPDATE_BOOKS, pastGoodDownToText, pickHedgeText, pickPlayableText, readGoodDownTo,
} from '@unit-talk/domain';
import { resolvePickFeedPosition } from './clv-service.js';

const PAGE = 200;
/** An update not sent within this time is dropped, not posted late. */
const EXPIRES_AFTER_MS = 15 * 60_000;

type Repositories = Pick<
  RepositoryBundle,
  'picks' | 'outbox' | 'providerOffers' | 'participants' | 'events' | 'eventParticipants' | 'pickNotices'
>;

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
     * What the last pass saw, by update. About a third of moves come back before the game, so an
     * update is saved only when a newer price says the same. Kept by the caller between passes.
     */
    seen?: Map<string, string>;
    /** Also looks for a hedge worth its fees on the other side. Off unless true. */
    hedges?: boolean;
  } = {},
): Promise<PickLineUpdateResult> {
  const now = options.now ?? new Date();
  const result: PickLineUpdateResult = { open: 0, compared: 0, saved: 0, failed: 0 };
  const stillSeen = new Map<string, string>();
  const { pickNotices, providerOffers } = repositories;
  if (!pickNotices || !providerOffers.listCurrentMarketOffers) return result;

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
        const limit = readGoodDownTo(feed.position, pick.metadata);
        const goodDownTo = limit ? evaluateGoodDownTo(feed.position, limit, offers, now) : undefined;
        const playable = evaluatePickPlayable(feed.position, offers, now, market);
        // The capper's own limit decides when it is too late. The default is for picks without one.
        const update = goodDownTo?.state === 'past'
          ? { ending: 'past-limit', ...pastGoodDownToText(pick.selection, goodDownTo) }
          : playable.state === 'turned' || (playable.state === 'late' && !limit)
            ? { ending: playable.state === 'late' ? 'better' : 'worse', ...pickPlayableText(pick.selection, playable) }
            : null;
        const hedge = options.hedges ? evaluatePickHedge(feed.position, offers, now, market) : null;
        if (hedge && hedge.state !== 'none') {
          const { title, text } = pickHedgeText(pick.selection, hedge);
          // Said once for a pick, and in place of the plain line update, which would tell members less.
          // Its key marks it as a hedge. The kind stays `line`, which the database already allows.
          if (await pickNotices.recordUpdate({
            key: `${pick.id}:line:hedge`, kind: 'line', pickId: pick.id,
            title, text: update && update.ending !== 'worse' ? `${text}\nIt is too late to bet the posted side now.` : text, expiresAt,
          })) result.saved += 1;
          continue;
        }
        if (!update) continue;
        // Once for each ending, so a line that keeps moving does not keep posting.
        const key = `${pick.id}:line:${update.ending}`;
        const newest = offers.reduce((latest, offer) => (offer.observedAt && offer.observedAt > latest ? offer.observedAt : latest), '');
        const before = options.seen?.get(key);
        // The same price read twice is still one reading. Keep the first time it was seen.
        stillSeen.set(key, before ?? newest);
        if (options.seen && !(before !== undefined && newest > before)) continue;
        const saved = await pickNotices.recordUpdate({
          key, kind: 'line', pickId: pick.id, title: update.title, text: update.text, expiresAt,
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
  if (options.seen) {
    options.seen.clear();
    for (const [key, at] of stillSeen) options.seen.set(key, at);
  }
  return result;
}
