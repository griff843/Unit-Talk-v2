import { discordGameTime } from './game-time.js';
import { readSettledParlayLegs } from '@unit-talk/contracts';
import { DISCORD_FAMILIES, buildPresentationEmbed, type PresentationEmbed } from './discord-presentation.js';
import { buildRecapEmbedData } from './recap-embed.js';
import { resolveStakeUnits } from './attribution/attribution-engine.js';

export type SettledPickResult = 'win' | 'loss' | 'push' | 'void';

/** A cancelled bet is shown as a void. Anything else that is not a final result is null. */
export function readSettledPickResult(value: unknown): SettledPickResult | null {
  if (value === 'cancelled') return 'void';
  return value === 'win' || value === 'loss' || value === 'push' || value === 'void' ? value : null;
}

export function settledProfitLossUnits(result: SettledPickResult, stakeUnits: number, odds: number | null): number {
  if (result === 'push' || result === 'void') return 0;
  if (result === 'loss') return -stakeUnits;
  if (odds === null || !Number.isFinite(odds) || odds === 0) return stakeUnits;
  return odds > 0 ? stakeUnits * (odds / 100) : stakeUnits * (100 / Math.abs(odds));
}

export type PickNoticeRendering =
  | { ok: true; embed: PresentationEmbed }
  | { ok: false; reason: string };

/** The game's start, as saved with the update. */
export const readStartsAt = (body: Record<string, unknown>): unknown =>
  (body['details'] as { startsAt?: unknown } | null | undefined)?.startsAt;

/** Whose pick an update is about, and the link to where it was posted. */
export interface OriginalPost {
  capper: string;
  url: string | null;
}

/**
 * What members read, built only from the fact saved with the event. A fact that cannot be
 * shown truthfully is refused with a reason, never padded with a guess.
 */
export function renderPickNotice(
  kind: string,
  body: Record<string, unknown>,
  post: OriginalPost | null = null,
): PickNoticeRendering {
  if (kind === 'line' || kind === 'availability') {
    const title = text(body['title']);
    const description = text(body['text']);
    if (!title || !description) return { ok: false, reason: 'the update has no title or text' };
    const starts = discordGameTime(readStartsAt(body));
    return { ok: true, embed: buildPresentationEmbed('service-alert', {
      title,
      description,
      fields: [
        ...(starts ? [{ name: 'Game starts', value: starts }] : []),
        ...(post ? [{ name: 'Pick by', value: post.capper }] : []),
        ...(post?.url ? [{ name: 'Original pick', value: `[See the post](${post.url})` }] : []),
      ],
    }) };
  }
  if (kind !== 'result' && kind !== 'correction') return { ok: false, reason: `unknown kind ${kind}` };

  const result = readSettledPickResult(body['result']);
  const market = text(body['market']);
  const selection = text(body['selection']);
  if (!result || !market || !selection) {
    return { ok: false, reason: 'the result, market or selection is missing' };
  }
  const stake = resolveStakeUnits(typeof body['stakeUnits'] === 'number' ? body['stakeUnits'] : null);
  if (stake.status !== 'canonical' || stake.stake_units === null) {
    return { ok: false, reason: `stake_units is ${stake.status}; no profit or loss can be shown` };
  }
  const was = readSettledPickResult(body['was']);
  // Only sent when the result stays and the price it was paid at does not.
  const wasOdds = typeof body['wasOdds'] === 'number' ? body['wasOdds'] : null;
  return {
    ok: true,
    embed: buildRecapEmbedData({
      market,
      selection,
      result: kind === 'correction' ? 'correction' : result,
      ...(kind === 'correction'
        ? { correctedResult: result, ...(was
            ? { previousResult: `${DISCORD_FAMILIES[was]}${wasOdds === null ? '' : ` at ${wasOdds > 0 ? '+' : ''}${wasOdds}`}` }
            : {}) }
        : {}),
      ...(wasOdds !== null && typeof body['odds'] === 'number' ? { odds: body['odds'] } : {}),
      stakeUnits: stake.stake_units,
      profitLossUnits: settledProfitLossUnits(
        result, stake.stake_units, typeof body['odds'] === 'number' ? body['odds'] : null),
      // Never shown until closing prices are marked trusted and the owner turns it on.
      clvPercent: null,
      submittedBy: text(body['capper']) ?? '',
      // Saved only for a parlay.
      legs: readSettledParlayLegs({ ticketType: 'parlay', legs: body['legs'] }, body['legOutcomes']),
    }),
  };
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
