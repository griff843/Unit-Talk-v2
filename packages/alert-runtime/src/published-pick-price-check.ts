/**
 * WORK-2026122531: plan the "is it still good?" text for each published pick from the
 * current prices. This only plans: it has no sender, reads no database and enqueues
 * nothing. The caller supplies the picks and rows of `provider_offer_current`, the table
 * every poll refreshes, and never `provider_offer_history`, where a quiet price can be old.
 */
import type { ProviderOfferRecord } from '@unit-talk/db';
import {
  evaluatePickPrice,
  formatPickPriceStatus,
  type PickPriceStatus,
  type PickQuote,
} from '@unit-talk/domain';

import {
  resolveDeliveredPick,
  type DeliveredPick,
  type PublishedPickInput,
  type SkippedPublishedPick,
} from './published-pick-line-update.js';

export interface PublishedPickPriceInput extends PublishedPickInput {
  startsAt: string | null;
  /** The worst number the capper would still take. Null when the capper set none. */
  limit: PickQuote | null;
}

export type CurrentPriceRow = Pick<
  ProviderOfferRecord,
  | 'provider_event_id'
  | 'provider_market_key'
  | 'provider_participant_id'
  | 'bookmaker_key'
  | 'line'
  | 'over_odds'
  | 'under_odds'
  | 'snapshot_at'
>;

export interface PlannedPickPriceCheck {
  pickId: string;
  /** Changes only when what the member reads, apart from the price's age, changes. */
  fingerprint: string;
  status: PickPriceStatus;
  text: string;
  destination: DeliveredPick['destination'];
}

export interface PublishedPickPricePlan {
  checks: PlannedPickPriceCheck[];
  skipped: SkippedPublishedPick[];
}

export interface PlanPublishedPickPriceChecksOptions {
  now: Date;
  /** A price seen longer ago than this is shown as unavailable, never as current. */
  maxAgeMs: number;
  /** The fingerprint last shown per pick. A pick whose status has not changed is not planned again. */
  lastShown?: ReadonlyMap<string, string>;
}

function fingerprintOf(status: PickPriceStatus, limit: PickQuote | null): string {
  const best = 'best' in status ? [status.best.line, status.best.odds, status.best.bookmakerKey] : [];
  return JSON.stringify([status.state, ...best, limit?.line ?? null, limit?.odds ?? null]);
}

export function planPublishedPickPriceChecks(
  picks: readonly PublishedPickPriceInput[],
  rows: readonly CurrentPriceRow[],
  options: PlanPublishedPickPriceChecksOptions,
): PublishedPickPricePlan {
  const checks: PlannedPickPriceCheck[] = [];
  const skipped: SkippedPublishedPick[] = [];

  for (const input of picks) {
    const pickId = input.pick.id;
    const resolved = resolveDeliveredPick(input);
    if ('reason' in resolved) {
      skipped.push({ pickId, reason: resolved.reason });
      continue;
    }
    const { identity, position, destination } = resolved;
    const prices = rows.flatMap((row) =>
      // A row with no book is the consensus, which nobody can bet.
      row.bookmaker_key &&
      row.snapshot_at &&
      row.provider_event_id === identity.providerEventId &&
      row.provider_market_key === identity.providerMarketKey &&
      (row.provider_participant_id ?? null) === identity.providerParticipantId
        ? [{
            bookmakerKey: row.bookmaker_key,
            line: row.line,
            overOdds: row.over_odds,
            underOdds: row.under_odds,
            observedAt: row.snapshot_at,
          }]
        : [],
    );
    const status = evaluatePickPrice({
      position,
      limit: input.limit,
      prices,
      startsAt: input.startsAt,
      now: options.now,
      maxAgeMs: options.maxAgeMs,
    });
    const fingerprint = fingerprintOf(status, input.limit);
    if (options.lastShown?.get(pickId) === fingerprint) continue;
    checks.push({
      pickId,
      fingerprint,
      status,
      text: formatPickPriceStatus(position, input.limit, status),
      destination,
    });
  }
  return { checks, skipped };
}
