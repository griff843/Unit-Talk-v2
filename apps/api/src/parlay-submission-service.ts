import { createHash, randomUUID } from 'node:crypto';
import {
  humanCapperDeliveryAuthorizationKey,
  isHumanCapperDeliveryAuthorized,
  isTrackOnlyPickMetadata,
  PARLAY_MARKET_KEY,
  priceParlay,
  readPickBreakdown,
  validateParlayTicket,
  type ParlayLegDisplay,
  type SubmissionLeg,
  type SubmissionPayload,
} from '@unit-talk/contracts';
import {
  mapValidatedSubmissionToSubmissionCreateInput,
  type PickLegInput,
  type PickRecord,
  type RepositoryBundle,
} from '@unit-talk/db';
import {
  createCanonicalPickFromSubmission,
  createValidatedSubmission,
  periodLabel,
} from '@unit-talk/domain';
import { ApiError } from './errors.js';
import { readAutomaticGradingBlock } from './grading-service.js';
import { assertOfficialSportTested } from './official-pick-sports.js';
import { normalizePickMarketKey } from './pick-market-key.js';
import { validateSmartFormRelationships, waivesEventExistenceGate } from './smart-form-validation.js';
import {
  checkEventExistenceGate,
  computeSubmissionIdempotencyKey,
  processSubmissionDuplicate,
  resolveNormalizedPickIdentityMetadata,
  stripCallerArtwork,
  type SubmissionProcessingResult,
} from './submission-service.js';

/** Ticket details a client may set. Everything else on the ticket is worked out here. */
const TICKET_FIELDS = ['sportsbook', 'sportsbookId', 'correlationId', 'traceparent'] as const;
const SELECTION_MAX_LENGTH = 180;
const PARLAY_ODDS_MAX_MAGNITUDE = 10_000_000;

interface CheckedLeg {
  saved: PickLegInput;
  display: ParlayLegDisplay;
  key: string;
  sport: string;
  /** The names this leg's game goes by. Two legs that share one are on the same game. */
  games: readonly string[];
  startsAt: string | null;
}

/**
 * Saves a parlay: one pick for the ticket and a row for each leg, in one transaction.
 *
 * The ticket is an ordinary pick from here on, so it is delivered, settled and counted once.
 * Each leg passes the checks a single pick passes. A leg that could never be graded
 * automatically is refused, because it would leave the whole ticket open.
 */
export async function processParlaySubmission(
  payload: SubmissionPayload,
  repositories: RepositoryBundle,
): Promise<SubmissionProcessingResult> {
  const { submissions, picks } = repositories;
  if (!submissions.processParlaySubmissionAtomic) {
    throw new Error('This submission store cannot save parlays');
  }
  const metadata = payload.metadata ?? {};
  // Nothing else may create a parlay: no other source has its legs checked here.
  if (
    payload.source !== 'smart-form' ||
    !(isTrackOnlyPickMetadata(metadata) || isHumanCapperDeliveryAuthorized(metadata))
  ) {
    refuse('A parlay must come from Smart Form, as Track Only or from an authorized capper.');
  }

  const given = payload.legs ?? [];
  // All at once; the first leg with a problem is the one reported.
  const checks = await Promise.allSettled(
    given.map((leg) => checkLeg(leg, payload, repositories)),
  );
  const legs: CheckedLeg[] = [];
  for (const [index, leg] of given.entries()) {
    const check = checks[index]!;
    if (check.status === 'fulfilled') {
      legs.push(check.value);
    } else {
      const error: unknown = check.reason;
      if (!(error instanceof ApiError)) throw error;
      throw new ApiError(
        error.status,
        error.code,
        `Leg ${index + 1} (${leg.selection || 'no selection'}): ${error.message}`,
        error.details,
      );
    }
  }

  const stakeUnits = payload.stakeUnits ?? 0;
  const ticketLegs = legs.map(({ saved, games }) => ({
    ...saved,
    eventName: gameOf(games, legs),
    line: saved.line ?? undefined,
  }));
  const { ok, errors } = validateParlayTicket({
    ticketType: 'parlay',
    legs: ticketLegs,
    stakeUnits,
    ...(payload.odds === undefined ? {} : { quotedOdds: payload.odds }),
  });
  if (!ok) refuse(`This parlay can't be saved: ${errors.join('; ')}.`);

  // Two bets on one game move together, so multiplying their prices gives a price no
  // sportsbook would pay.
  const sameGame = new Set(ticketLegs.map((leg) => leg.eventName)).size < legs.length;
  if (sameGame && payload.odds === undefined) {
    throw new ApiError(
      422,
      'PARLAY_PRICE_REQUIRED',
      'Two of these legs are on the same game. Enter the combined odds your sportsbook shows.',
    );
  }
  const odds = payload.odds ?? priceParlay(ticketLegs, stakeUnits).americanOdds;
  if (Math.abs(odds) > PARLAY_ODDS_MAX_MAGNITUDE) refuse('The combined odds are too long to save.');

  const idempotencyKey = createHash('sha256')
    .update(JSON.stringify([PARLAY_MARKET_KEY, legs.map((leg) => leg.key).sort(), stakeUnits, odds]))
    .digest('hex')
    .slice(0, 32);
  const existing = await picks.findPickByIdempotencyKey(idempotencyKey);
  const ticket = buildTicket(payload, legs, odds, sameGame);
  if (isHumanCapperDeliveryAuthorized(metadata)) assertOfficialSportTested(ticket.metadata);
  if (existing) return processSubmissionDuplicate(existing, ticket);

  const submission = createValidatedSubmission(randomUUID(), ticket);
  const { pick, lifecycleEvent } = createCanonicalPickFromSubmission(submission);
  const saved = await submissions.processParlaySubmissionAtomic({
    submission: mapValidatedSubmissionToSubmissionCreateInput(submission),
    event: {
      submissionId: submission.id,
      eventName: 'submission.accepted',
      payload: { source: ticket.source, market: ticket.market, selection: ticket.selection },
      createdAt: submission.receivedAt,
    },
    pick,
    idempotencyKey,
    lifecycleEvent,
    legs: legs.map((leg) => leg.saved),
  });
  if (!saved) {
    const winner = await picks.findPickByIdempotencyKey(idempotencyKey);
    if (winner) return processSubmissionDuplicate(winner, ticket);
    throw new Error('The parlay could not be saved, and no matching parlay exists');
  }
  // No promotion scoring: it judges one market's edge, and a person chose this ticket.
  return {
    submission,
    submissionRecord: saved.submission,
    submissionEventRecord: saved.submissionEvent ?? undefined,
    pick,
    pickRecord: saved.pick,
    lifecycleEvent,
    lifecycleEventRecord: saved.lifecycleEvent!,
  };
}

/** One name for a leg's game: that of the first leg on it. */
function gameOf(games: readonly string[], legs: readonly CheckedLeg[]): string {
  const first = legs.find((leg) => leg.games.some((name) => games.includes(name)));
  return first?.games[0] ?? '';
}

async function checkLeg(
  leg: SubmissionLeg,
  ticket: SubmissionPayload,
  repositories: RepositoryBundle,
): Promise<CheckedLeg> {
  const market = normalizePickMarketKey(leg.market);
  // The leg takes the ticket's stake, capper and delivery decision, so it is checked as the
  // single pick it would have been.
  const single: SubmissionPayload = {
    source: ticket.source,
    submittedBy: ticket.submittedBy,
    market,
    selection: leg.selection,
    line: leg.line,
    odds: leg.odds,
    stakeUnits: ticket.stakeUnits,
    eventName: leg.eventName,
    metadata: {
      ...stripCallerArtwork(leg.metadata ?? {}),
      ticketType: 'single',
      distributionMode: ticket.metadata?.['distributionMode'],
      [humanCapperDeliveryAuthorizationKey]: ticket.metadata?.[humanCapperDeliveryAuthorizationKey],
      ...(ticket.submittedBy ? { capper: ticket.submittedBy } : {}),
    },
  };
  const outcome = await validateSmartFormRelationships(single, repositories.referenceData);
  if (outcome.kind === 'not-smart-form') refuse('its details are missing.');
  const eventName = leg.eventName?.trim() ?? '';
  if (eventName && !waivesEventExistenceGate(outcome)) {
    await checkEventExistenceGate(eventName, repositories.events);
  }
  const { odds } = leg;
  if (odds === undefined) refuse('its odds are missing.');

  const metadata: Record<string, unknown> = {
    ...single.metadata,
    ...(await resolveNormalizedPickIdentityMetadata(single, single.metadata ?? {}, repositories)),
  };
  delete metadata[humanCapperDeliveryAuthorizationKey];
  const saved: PickLegInput = {
    id: randomUUID(),
    market,
    selection: leg.selection,
    line: leg.line ?? null,
    odds,
    metadata,
  };
  if (readAutomaticGradingBlock(saved as unknown as PickRecord)) {
    refuse('this kind of bet is settled by hand, so it can only be sent as a single.');
  }

  const eventId = readText(metadata, 'eventId');
  const shownStart = readText(metadata, 'eventTime');
  const sport = readText(metadata, 'sport') ?? readText(metadata, 'participantResolution', 'sportId') ?? '';
  return {
    saved,
    display: {
      selection: legText(market, leg.selection),
      eventName: eventName || null,
      odds,
      ...(shownStart ? { startsAt: shownStart } : {}),
    },
    key: computeSubmissionIdempotencyKey(single),
    sport,
    games: [
      [sport, eventName, readText(metadata, 'date') ?? ''].join('|').toLowerCase(),
      ...(eventId ? [eventId] : []),
    ],
    startsAt: readText(metadata, 'eventStartTime'),
  };
}

function buildTicket(
  payload: SubmissionPayload,
  legs: readonly CheckedLeg[],
  odds: number,
  sameGame: boolean,
): SubmissionPayload {
  const given = payload.metadata ?? {};
  const sports = [...new Set(legs.map((leg) => leg.sport.toUpperCase()))];
  const starts = legs.flatMap((leg) => (leg.startsAt ? [leg.startsAt] : []));
  const breakdown = readPickBreakdown(given);
  // Members are shown the same starts on the ticket as on its legs.
  const shown = legs.flatMap((leg) => (leg.display.startsAt ? [leg.display.startsAt] : []));
  const first = earliest(starts);
  return {
    source: payload.source,
    submittedBy: payload.submittedBy,
    market: PARLAY_MARKET_KEY,
    selection: ticketText(legs.map((leg) => leg.display.selection)),
    odds,
    stakeUnits: payload.stakeUnits,
    metadata: {
      ...Object.fromEntries(
        TICKET_FIELDS.flatMap((key) => (typeof given[key] === 'string' ? [[key, given[key]]] : [])),
      ),
      ticketType: 'parlay',
      distributionMode: given['distributionMode'],
      [humanCapperDeliveryAuthorizationKey]: given[humanCapperDeliveryAuthorizationKey],
      ...(payload.submittedBy
        ? { capper: payload.submittedBy, submittedBy: payload.submittedBy }
        : {}),
      ...(sports.length === 1 && legs[0] ? { sport: legs[0].sport } : {}),
      legSports: sports,
      legs: legs.map((leg) => leg.display),
      ...(breakdown ? { breakdown } : {}),
      sameGame,
      oddsSource: payload.odds === undefined ? 'legs' : 'sportsbook',
      // When the first leg starts, the ticket is closed.
      ...(first && starts.length === legs.length ? { eventStartTime: first } : {}),
      ...(shown.length === legs.length ? { eventTime: earliest(shown) } : {}),
    },
  };
}

const earliest = (starts: readonly string[]): string | undefined =>
  [...starts].sort((left, right) => Date.parse(left) - Date.parse(right))[0];

/** `3-leg parlay: Lakers ML + Suns -3.5 + 1 more`, whole legs only. */
function ticketText(selections: readonly string[]): string {
  const head = `${selections.length}-leg parlay: `;
  for (let shown = selections.length; shown > 0; shown -= 1) {
    const rest = selections.length - shown;
    const text = head + selections.slice(0, shown).join(' + ') + (rest > 0 ? ` + ${rest} more` : '');
    if (text.length <= SELECTION_MAX_LENGTH) return text;
  }
  return `${selections.length}-leg parlay`;
}

/** A leg has no Market field next to it, so its text says what the market would. */
function legText(market: string, selection: string): string {
  const moneyline = /(?:^|_)moneyline$/u.test(market) && !/\bML$|moneyline$/iu.test(selection.trim());
  const period = periodLabel(market);
  return `${selection.trim()}${moneyline ? ' ML' : ''}${period ? ` (${period})` : ''}`;
}

function readText(value: unknown, ...path: string[]): string | null {
  let current = value;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return null;
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === 'string' && current.trim() ? current.trim() : null;
}

function refuse(message: string): never {
  throw new ApiError(422, 'PARLAY_INVALID', message);
}
