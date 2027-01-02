/**
 * Tell members when the player in an open, published pick may not play. Saving is all this does: the
 * worker sends it later, behind the pick-notice switches, to the channel that got the pick, and the
 * database refuses a pick that was never delivered to members.
 */
import {
  availabilityChangeText, decideAvailabilityChange, evaluateQuietPrices, QUIET_BEFORE_START_MS, QUIET_GAME_MARKETS,
  QUIET_LOOKBACK_MS, QUIET_PLAYER_MARKETS, quietPricesText, type AvailabilityReport, type StoredPrice,
} from '@unit-talk/alert-runtime';
import type { RepositoryBundle, StoredPriceReader } from '@unit-talk/db';
import { resolvePickFeedPosition } from './clv-service.js';

const PAGE = 200;
/** An update not sent within this time is dropped, not posted late. */
const EXPIRES_AFTER_MS = 15 * 60_000;
/** The quiet-price rule was measured on NBA games only. */
const QUIET_PRICE_SPORTS: ReadonlySet<string> = new Set(['NBA']);

type Repositories = Pick<
  RepositoryBundle,
  'picks' | 'outbox' | 'providerOffers' | 'participants' | 'events' | 'eventParticipants' | 'pickNotices'
>;

export interface PickAvailabilityUpdateOptions {
  storedPrices: StoredPriceReader;
  /** Dated reports about one player, by participant id. None is connected: no free source allows this use. */
  reports?: (participantId: string) => Promise<readonly AvailabilityReport[]>;
  now?: Date;
  logger?: Pick<Console, 'error'>;
}

export interface PickAvailabilityUpdateResult {
  open: number;
  checked: number;
  saved: number;
  failed: number;
}

export async function runPickAvailabilityUpdates(
  repositories: Repositories,
  options: PickAvailabilityUpdateOptions,
): Promise<PickAvailabilityUpdateResult> {
  const now = options.now ?? new Date();
  const result: PickAvailabilityUpdateResult = { open: 0, checked: 0, saved: 0, failed: 0 };
  const { pickNotices } = repositories;
  if (!pickNotices) return result;

  for (let offset = 0; ; offset += PAGE) {
    const picks = await repositories.picks.listByLifecycleStates(['posted'], PAGE, offset);
    for (const pick of picks) {
      if ((pick.metadata as Record<string, unknown> | null)?.['distributionMode'] === 'track-only') continue;
      try {
        if (!(await repositories.outbox.listByPickId(pick.id)).some((row) => row.status === 'sent')) continue;
        result.open += 1;
        const feed = await resolvePickFeedPosition(pick, repositories);
        const startsAt = Date.parse(feed?.startsAt ?? '');
        // A team pick names no player, so there is no one to check.
        if (!feed?.providerParticipantId || !(startsAt > now.getTime())) continue;
        const player = await repositories.participants.findByExternalId(feed.providerParticipantId);
        if (!player) continue;
        result.checked += 1;
        const expiresAt = new Date(Math.min(now.getTime() + EXPIRES_AFTER_MS, startsAt)).toISOString();
        const save = async (key: string, message: { title: string; text: string }) => {
          if (await pickNotices.recordUpdate({ key: `${pick.id}:availability:${key}`, kind: 'availability', pickId: pick.id, title: message.title,
            // In a channel shared by every pick, two picks on one player must not look alike.
            text: `Pick: ${pick.selection}\n${message.text}`, expiresAt, details: { pickId: pick.id, eventId: feed.providerEventId, startsAt: feed.startsAt } })) {
            result.saved += 1;
          }
        };

        const reports = (await options.reports?.(player.id) ?? []).filter((report) => report.participantId === player.id);
        for (const kind of ['injury', 'lineup'] as const) {
          const change = decideAvailabilityChange(reports.filter((report) => report.kind === kind), pick.posted_at, now);
          if (change) await save(change.key, availabilityChangeText(change));
        }

        // With a real report there is nothing to guess from prices.
        if (reports.length > 0 || !QUIET_PRICE_SPORTS.has(player.sport ?? '') || startsAt - now.getTime() > QUIET_BEFORE_START_MS) continue;
        const scope = {
          providerKey: feed.providerKey, providerEventId: feed.providerEventId,
          from: new Date(now.getTime() - QUIET_LOOKBACK_MS).toISOString(), to: now.toISOString(),
        };
        const read = async (providerParticipantId: string | null, marketKeys: readonly string[]) =>
          (await options.storedPrices.list({ ...scope, providerParticipantId, marketKeys })).map((row): StoredPrice => ({
            marketKey: row.provider_market_key,
            bookmakerKey: row.bookmaker_key,
            line: row.line === null ? null : Number(row.line),
            overOdds: row.over_odds,
            underOdds: row.under_odds,
            observedAt: row.snapshot_at,
          }));
        const quiet = evaluateQuietPrices(
          await read(feed.providerParticipantId, QUIET_PLAYER_MARKETS), await read(null, QUIET_GAME_MARKETS),
          await options.storedPrices.lastPlayerCollection({ ...scope, marketKeys: QUIET_PLAYER_MARKETS }), now);
        // Once for each pick: a price that moves and stops again is not new information.
        if (quiet.state === 'quiet') await save('quiet-prices', quietPricesText(player.display_name, quiet));
      } catch (error) {
        result.failed += 1;
        options.logger?.error(JSON.stringify({
          service: 'pick-availability-updates', event: 'pick.failed', pickId: pick.id,
          error: error instanceof Error ? error.message : String(error),
        }));
      }
    }
    if (picks.length < PAGE) return result;
  }
}
