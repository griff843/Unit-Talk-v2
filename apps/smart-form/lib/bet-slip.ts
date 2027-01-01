/**
 * The multi-leg bet slip (UTV2-1915) and the parlay it is sent as.
 *
 * Pure on purpose: no React and no I/O, so every rule below is testable without a browser.
 *
 *  - The combined price comes from `priceParlay` in `@unit-talk/contracts`, which the API uses
 *    too. Never work it out here, or the price shown and the price saved can differ.
 *  - The API decides whether two legs collide. This module keeps both and never drops one,
 *    because a dropped leg is one the capper believes was placed.
 */

import {
  isValidAmericanOdds,
  PARLAY_MARKET_KEY,
  PARLAY_MAX_LEGS,
  PARLAY_MIN_LEGS,
  priceParlay,
} from '@unit-talk/contracts/ticket';
import type { SubmitPickPayload } from './api-client';
import { resolveBreakdown } from './breakdown';
import { betFormSchema, type BetFormValues } from './form-schema';
import { buildSelectionString, distributionModeFor } from './form-utils';
import { getMarketTypeLabel, type MarketTypeId } from './market-types';

/** Ticket-level ceiling. Beyond this the slip is refused rather than truncated. */
export const MAX_SLIP_LEGS = PARLAY_MAX_LEGS;

export interface SlipLeg {
  /** Stable within a session; used as a React key and as the remove/move handle. */
  readonly id: string;
  readonly values: BetFormValues;
  /** What this leg would send as a single pick, fixed when it was added. */
  readonly payload: SubmitPickPayload;
}

export interface LegSummary {
  readonly id: string;
  readonly sport: string;
  readonly marketLabel: string;
  readonly eventName: string;
  readonly selection: string;
  readonly odds: number;
  readonly sportsbook: string | null;
}

/**
 * Which thing a refusal is about (UTV2-1916).
 *
 * UTV2-1915 shipped a single refusal region above the leg list, so every
 * refusal — including one that named a specific leg — was rendered in the same
 * place. In a three-leg slip that leaves the operator to work out which row the
 * message means, and nothing in the value said. The scope carries that, so the
 * renderer attaches a message to a row by *identity* rather than by position:
 *
 *  - `draft` — the candidate leg being composed in the form. It is not on the
 *    slip, so there is no row to attach it to and it must not be attributed to
 *    one.
 *  - `leg` — a leg that is already on the slip, named by its own id.
 *  - `slip` — the ticket as a whole. Attaching this to a leg would blame an
 *    arbitrary row for a condition none of them caused.
 */
export type RefusalScope =
  | { readonly kind: 'draft' }
  | { readonly kind: 'leg'; readonly legId: string }
  | { readonly kind: 'slip' };

export type SlipRefusal =
  | {
      readonly code: 'leg_incomplete';
      readonly scope: RefusalScope;
      readonly fields: readonly string[];
      readonly message: string;
    }
  | {
      readonly code: 'leg_refused';
      readonly scope: RefusalScope;
      readonly message: string;
    }
  | { readonly code: 'slip_full'; readonly scope: RefusalScope; readonly message: string };

/**
 * The id of the leg a refusal is about, or `null` when it is about no single
 * leg. Reading the scope through this helper rather than by hand is what keeps
 * a draft- or slip-scoped refusal from being rendered at a row.
 */
export function refusalLegId(refusal: SlipRefusal): string | null {
  return refusal.scope.kind === 'leg' ? refusal.scope.legId : null;
}

export type AddLegResult =
  | { readonly ok: true; readonly legs: readonly SlipLeg[]; readonly added: SlipLeg }
  | { readonly ok: false; readonly legs: readonly SlipLeg[]; readonly refusal: SlipRefusal };

/**
 * Operator-facing field names, keyed by the schema path zod reports. Kept next
 * to the refusal that uses them so a renamed field cannot silently degrade to
 * the generic fallback in one place while staying correct in another.
 */
const FIELD_LABELS: Record<string, string> = {
  sport: 'Sport',
  marketType: 'Market',
  eventName: 'Matchup or event',
  odds: 'Odds',
  goodDownToLine: 'Good down to number',
  goodDownToOdds: 'Good down to price',
  units: 'Units',
  capperConviction: 'Conviction',
  team: 'Team',
  playerName: 'Player',
  statType: 'Stat',
  line: 'Line',
  direction: 'Over or under',
  gameDate: 'Date',
};

function labelFor(path: PropertyKey | undefined): string {
  return FIELD_LABELS[String(path)] ?? 'Selection';
}

/**
 * The fields a candidate leg is still missing, in schema order and de-duplicated.
 * Empty means the leg is complete enough to enter the slip.
 */
export function describeIncompleteLeg(values: Partial<BetFormValues>): readonly string[] {
  const parsed = betFormSchema.safeParse(values);
  if (parsed.success) return [];
  return [...new Set(parsed.error.issues.map((issue) => labelFor(issue.path[0])))];
}

/**
 * Add a candidate leg. Refuses an incomplete leg and a full slip; never
 * partially applies. The caller keeps the operator's entries on refusal —
 * `legs` is returned unchanged precisely so a refusal cannot be mistaken for a
 * mutation.
 */
export function addLeg(
  legs: readonly SlipLeg[],
  values: Partial<BetFormValues>,
  /** Builds what the leg sends. It throws, with a message for the capper, to refuse the leg. */
  toPayload: (values: BetFormValues) => SubmitPickPayload,
  makeId: () => string,
): AddLegResult {
  if (legs.length >= MAX_SLIP_LEGS) {
    return {
      ok: false,
      legs,
      refusal: {
        code: 'slip_full',
        // Slip-scoped: the ceiling is a property of the ticket, not of any leg
        // on it. No existing leg caused it and none is at fault for it.
        scope: { kind: 'slip' },
        message: `A slip holds at most ${MAX_SLIP_LEGS} legs. Remove a leg before adding another.`,
      },
    };
  }

  const parsed = betFormSchema.safeParse(values);
  if (!parsed.success) {
    const fields = describeIncompleteLeg(values);
    return {
      ok: false,
      legs,
      refusal: {
        code: 'leg_incomplete',
        // Draft-scoped, never leg-scoped: this candidate never entered the
        // slip, so there is no row that carries it. Attributing it to the last
        // committed leg would mark a leg the operator completed correctly.
        scope: { kind: 'draft' },
        fields,
        message: `This leg is not complete. Add or check: ${fields.join(', ')}.`,
      },
    };
  }

  let payload: SubmitPickPayload;
  try {
    payload = toPayload(parsed.data);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'This leg cannot be added.';
    return { ok: false, legs, refusal: { code: 'leg_refused', scope: { kind: 'draft' }, message } };
  }

  const added: SlipLeg = { id: makeId(), values: parsed.data, payload };
  return { ok: true, legs: [...legs, added], added };
}

/** Remove one leg by id. An unknown id returns the list unchanged. */
export function removeLeg(legs: readonly SlipLeg[], id: string): readonly SlipLeg[] {
  const index = legs.findIndex((leg) => leg.id === id);
  if (index === -1) return legs;
  return [...legs.slice(0, index), ...legs.slice(index + 1)];
}

/**
 * Move one leg by one position. Moving the first leg up, or the last leg down,
 * returns the list unchanged rather than wrapping — wrapping would silently
 * reorder a slip the operator was only nudging.
 */
export function moveLeg(
  legs: readonly SlipLeg[],
  id: string,
  direction: 'up' | 'down',
): readonly SlipLeg[] {
  const from = legs.findIndex((leg) => leg.id === id);
  if (from === -1) return legs;
  const to = direction === 'up' ? from - 1 : from + 1;
  if (to < 0 || to >= legs.length) return legs;
  const next = [...legs];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved);
  return next;
}

/** Display-only projection of a leg. Carries no derived price of any kind. */
export function summarizeLeg(leg: SlipLeg): LegSummary {
  const { values } = leg;
  return {
    id: leg.id,
    sport: values.sport,
    marketLabel: getMarketTypeLabel(values.marketType as MarketTypeId),
    eventName: values.eventName,
    selection: buildSelectionString(values),
    odds: values.odds,
    sportsbook: values.sportsbook?.trim() ? values.sportsbook : null,
  };
}

export function summarizeSlip(legs: readonly SlipLeg[]): readonly LegSummary[] {
  return legs.map(summarizeLeg);
}

/** Whether a leg is this same bet. First half and full game read alike, so the words alone can't tell. */
export function isSameBet(leg: SlipLeg, values: BetFormValues): boolean {
  return (['sport', 'gameDate', 'eventName', 'marketType'] as const).every((field) => leg.values[field] === values[field]) &&
    buildSelectionString(leg.values) === buildSelectionString(values);
}

/** What applies to the whole parlay rather than to a leg. */
export interface ParlayTerms {
  units: number;
  trackOnly: boolean | undefined;
  capper?: string | undefined;
  breakdownWhy?: string | undefined;
  breakdownRisk?: string | undefined;
  /** The combined price the sportsbook shows, as typed. Blank means work it out from the legs. */
  sportsbookOdds?: number | string | undefined;
}

/** The parlay's price, or null while it can't be known. */
export function parlayOdds(legs: readonly SlipLeg[], sportsbookOdds: ParlayTerms['sportsbookOdds']): number | null {
  if (sportsbookOdds !== undefined && sportsbookOdds !== '') {
    const typed = Number(sportsbookOdds);
    return isValidAmericanOdds(typed) ? typed : null;
  }
  if (legs.length < PARLAY_MIN_LEGS || hasSameGameLegs(legs)) return null;
  return priceParlay(
    legs.map(({ id, payload, values }) => ({
      id, market: payload.market, selection: payload.selection, eventName: values.eventName, odds: values.odds,
    })),
    1,
  ).americanOdds;
}

/** Legs on one game are priced together by the sportsbook, so their prices can't be multiplied. */
export function hasSameGameLegs(legs: readonly SlipLeg[]): boolean {
  const games = legs.map(({ payload, values }) =>
    String(payload.metadata?.['eventId'] ?? [values.sport, values.eventName, values.gameDate].join('|').toLowerCase()),
  );
  return new Set(games).size < games.length;
}

/** Why the slip can't be sent as it is, or null when it can. An empty slip is a single pick. */
export function parlayProblem(
  legs: readonly SlipLeg[],
  sportsbookOdds: ParlayTerms['sportsbookOdds'],
): string | null {
  if (legs.length === 0) return null;
  if (legs.length < PARLAY_MIN_LEGS) {
    return 'Add another leg to make a parlay, or remove this one to send a single pick.';
  }
  if (parlayOdds(legs, sportsbookOdds) !== null) return null;
  return sportsbookOdds === undefined || sportsbookOdds === ''
    ? 'Two legs are on the same game. Enter the combined odds your sportsbook shows.'
    : 'Combined odds must be a whole number, such as +264 or -105.';
}

/** The whole slip as one submission. Call it only when `parlayProblem` finds nothing. */
export function buildParlayPayload(legs: readonly SlipLeg[], terms: ParlayTerms): SubmitPickPayload {
  const books = new Set(legs.map((leg) => leg.values.sportsbook?.trim() ?? ''));
  const { sportsbook, sportsbookId } = legs[0]?.payload.metadata ?? {};
  const typed = terms.sportsbookOdds;
  const breakdown = resolveBreakdown(terms);
  return {
    source: 'smart-form',
    submittedBy: terms.capper,
    market: PARLAY_MARKET_KEY,
    selection: `${legs.length}-leg parlay`,
    ...(typed === undefined || typed === '' ? {} : { odds: Number(typed) }),
    stakeUnits: terms.units,
    metadata: {
      ticketType: 'parlay',
      distributionMode: distributionModeFor(terms.trackOnly),
      capper: terms.capper,
      ...(breakdown ? { breakdown } : {}),
      ...(books.size === 1 ? { sportsbook, sportsbookId } : {}),
    },
    legs: legs.map((leg) => leg.payload),
  };
}

/**
 * Re-validate every leg already on the slip and return one leg-scoped refusal
 * per leg that no longer satisfies the schema.
 *
 * A leg is validated on entry, so this is empty on a slip built by the current
 * schema — which is the point: it is the mechanism by which a leg committed
 * under one set of rules cannot sit silently on a slip once the rules tighten.
 * Every refusal it returns names the leg it is about, so the renderer can put
 * it at that row rather than in a shared region above the list.
 */
export function revalidateSlip(legs: readonly SlipLeg[]): readonly SlipRefusal[] {
  const refusals: SlipRefusal[] = [];
  for (const leg of legs) {
    const fields = describeIncompleteLeg(leg.values);
    if (fields.length === 0) continue;
    refusals.push({
      code: 'leg_incomplete',
      scope: { kind: 'leg', legId: leg.id },
      fields,
      message: `This leg is no longer complete. Add or check: ${fields.join(', ')}.`,
    });
  }
  return refusals;
}

/** The refusal attached to one leg, or null. Matches on id, never on position. */
export function refusalForLeg(
  refusals: readonly SlipRefusal[],
  legId: string,
): SlipRefusal | null {
  return refusals.find((refusal) => refusalLegId(refusal) === legId) ?? null;
}

/**
 * Leg id -> message, for the renderer. A refusal that names no leg is absent
 * from this map by construction, so it structurally cannot reach a row.
 */
export function legRefusalMessages(
  refusals: readonly SlipRefusal[],
): Readonly<Record<string, string>> {
  const byLeg: Record<string, string> = {};
  for (const refusal of refusals) {
    const legId = refusalLegId(refusal);
    if (legId === null) continue;
    if (byLeg[legId] === undefined) byLeg[legId] = refusal.message;
  }
  return byLeg;
}
