import {
  isParlayTicket,
  priceSettledParlay,
  resolveParlayTicketOutcome,
  type ParlayLegInput,
  type ParlayLegResult,
} from '@unit-talk/contracts';
import type { PickLegRecord, PickRecord, RepositoryBundle } from '@unit-talk/db';
import type { GradingPickResult } from './grading-service.js';
import type {
  AutomaticSettlementResult,
  GradingContext,
  ParlayContext,
  ParlayLegContext,
  VoidContext,
} from './settlement-service.js';

type BetSettler = (
  result: AutomaticSettlementResult,
  context: GradingContext | VoidContext,
) => Promise<GradingPickResult>;

/** The legs of every parlay among these picks. No parlay means no read. */
export async function readParlayLegs(
  picks: readonly PickRecord[],
  repositories: Pick<RepositoryBundle, 'pickLegs'>,
): Promise<Map<string, PickLegRecord[]>> {
  const tickets = picks.filter((pick) => isParlayTicket(pick.metadata)).map((pick) => pick.id);
  if (tickets.length === 0) return new Map();
  if (!repositories.pickLegs) throw new Error('Parlay legs cannot be read here');
  return repositories.pickLegs.listByPickIds(tickets);
}

/**
 * Grades a parlay: every leg by the rules of a single pick, then the ticket.
 *
 * Nothing is remembered between passes. Each pass reads every leg again, so a result the feed
 * corrects before the ticket settles is used as corrected.
 */
export async function gradeParlay(
  ticket: PickRecord,
  legs: readonly PickLegRecord[],
  gradeBet: (bet: PickRecord, details: GradingPickResult[], settle: BetSettler) => Promise<void>,
  settle: (
    result: AutomaticSettlementResult,
    context: ParlayContext,
  ) => Promise<GradingPickResult>,
  /** Which of the reasons legs are waiting for says most. The first one when it has no answer. */
  chooseReason: (reasons: readonly string[]) => string | undefined,
): Promise<GradingPickResult> {
  const skip = (reason: string): GradingPickResult => ({
    pickId: ticket.id,
    outcome: 'skipped',
    reason,
  });
  if (legs.length < 2) return skip('parlay_legs_missing');

  const graded: ParlayLegContext[] = [];
  const results: ParlayLegResult[] = [];
  const waitingFor: string[] = [];
  for (const leg of legs) {
    const said: GradingPickResult[] = [];
    let outcome: ParlayLegResult['outcome'] = 'pending';
    let evidence: Record<string, unknown> = {};
    await gradeBet(legAsBet(ticket, leg), said, async (result, context) => {
      outcome = result;
      evidence = context;
      return { pickId: leg.id, outcome: 'graded', result };
    });
    if (outcome === 'pending') waitingFor.push(said[0]?.reason ?? 'unspecified');
    results.push({ legId: leg.id, outcome });
    graded.push({
      ...evidence,
      legId: leg.id,
      position: leg.position,
      market: leg.market,
      selection: leg.selection,
      line: leg.line,
      odds: leg.odds,
      outcome,
    });
  }

  const priced = legs.map(toLegInput);
  const resolution = resolveParlayTicketOutcome(priced, results);
  if (resolution.outcome === null) {
    // The leg's own reason, so a parlay counts in the health of grading as a single pick does.
    return skip(chooseReason(waitingFor) ?? waitingFor[0] ?? 'unspecified');
  }

  const context: ParlayContext = { ticketType: 'parlay', legs: graded };
  if (resolution.outcome === 'win' && resolution.survivingLegIds.length < legs.length) {
    // Legs on one game are priced together by the sportsbook, so what is left of them has a
    // price only the sportsbook knows. A person enters it.
    const games = graded
      .filter((leg) => leg.outcome === 'win')
      .map((leg) => leg['eventId']);
    if (new Set(games).size < games.length) return skip('parlay_price_needs_person');
    const price = priceSettledParlay(priced, resolution, 1);
    if (!price) return skip('parlay_price_needs_person');
    context.settledOdds = price.americanOdds;
  }
  return settle(resolution.outcome, context);
}

/** The single pick this leg would have been, so one set of grading rules covers both. */
export function legAsBet(ticket: PickRecord, leg: PickLegRecord): PickRecord {
  const own = asRecord(leg.metadata);
  const text = (key: string) => {
    const value = own[key];
    return typeof value === 'string' && value ? value : null;
  };
  return {
    ...ticket,
    id: leg.id,
    market: leg.market,
    selection: leg.selection,
    line: leg.line,
    odds: leg.odds,
    participant_id: text('participantId') ?? text('playerId'),
    player_id: text('playerId'),
    sport_id: text('sport'),
    market_type_id: text('marketTypeId'),
    metadata: {
      ...own,
      // What keeps a Track Only ticket apart from a delivered one is the ticket's, not the leg's.
      distributionMode: asRecord(ticket.metadata)['distributionMode'],
    } as PickRecord['metadata'],
  };
}

function toLegInput(leg: PickLegRecord): ParlayLegInput {
  return {
    id: leg.id,
    eventName: '',
    market: leg.market,
    selection: leg.selection,
    line: leg.line ?? undefined,
    odds: leg.odds,
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
