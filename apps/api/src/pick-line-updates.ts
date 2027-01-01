/**
 * WORK-2026122996: compare each open, published pick with what books offer now, and save one
 * update when the line has moved. Saving is all this does: the worker sends it later, behind the
 * pick-notice switches, and the database refuses a pick that was never delivered to members.
 */
import type { RepositoryBundle } from '@unit-talk/db';
import {
  evaluateGoodDownTo, evaluatePickHedge, evaluatePickLine, LINE_UPDATE_BOOKS, pastGoodDownToText, pickHedgeText, pickLineUpdateText, readGoodDownTo,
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
    /** Also says whether the price is within the capper's own "Good down to". Off unless true. */
    goodDownTo?: boolean;
    /** Also looks for a hedge worth its fees on the other side. Off unless true. */
    hedges?: boolean;
  } = {},
): Promise<PickLineUpdateResult> {
  const now = options.now ?? new Date();
  const result: PickLineUpdateResult = { open: 0, compared: 0, saved: 0, failed: 0 };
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
        const hedge = options.hedges ? evaluatePickHedge(feed.position, offers, now, market) : null;
        if (hedge && hedge.state !== 'none') {
          // Said once for a pick, and in place of the plain line update, which would tell members less.
          // Its key marks it as a hedge. The kind stays `line`, which the database already allows.
          if (await pickNotices.recordUpdate({
            key: `${pick.id}:line:hedge`, kind: 'line', pickId: pick.id,
            ...pickHedgeText(pick.selection, hedge), expiresAt,
          })) result.saved += 1;
          continue;
        }
        const limit = options.goodDownTo ? readGoodDownTo(feed.position, pick.metadata) : null;
        const goodDownTo = limit ? evaluateGoodDownTo(feed.position, limit, offers, now) : undefined;
        if (goodDownTo?.state === 'past') {
          // Said once, and in place of the plain line update, which would tell members less.
          if (await pickNotices.recordUpdate({
            key: `${pick.id}:line:past-limit`, kind: 'line', pickId: pick.id,
            ...pastGoodDownToText(pick.selection, goodDownTo), expiresAt,
          })) result.saved += 1;
          continue;
        }
        const update = evaluatePickLine(feed.position, offers, now, market);
        if (update.state === 'none') continue;
        const saved = await pickNotices.recordUpdate({
          // Once for each direction, so a line that keeps moving does not keep posting.
          key: `${pick.id}:line:${update.pickNumber}`,
          kind: 'line',
          pickId: pick.id,
          ...pickLineUpdateText(pick.selection, update, goodDownTo),
          expiresAt,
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
    if (picks.length < PAGE) return result;
  }
}
