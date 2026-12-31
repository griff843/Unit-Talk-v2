import { isParlayTicket } from '@unit-talk/contracts';
import { ApiError } from './errors.js';

/**
 * The sports whose official picks may be posted to members.
 *
 * Collecting a sport does not put it here. A sport is added once its Track Only picks have been
 * saved, priced and settled correctly in production. That is a one-line change that takes effect
 * at the next approved deployment, and the deployment request must name it as a delivery change.
 *
 * Every other sport, and a pick that names no sport, can only be Track Only.
 */
export const OFFICIAL_PICK_SPORTS: readonly string[] = ['NBA', 'NFL'];

/**
 * Null when a pick with this metadata may be official. Otherwise the sport that stops it, or
 * 'unknown'. Smart Form names the sport twice, and both must be allowed. A parlay names the
 * sport of every leg, and one untested sport stops the ticket.
 */
export function findUntestedOfficialSport(metadata: unknown): string | null {
  const pick = asRecord(metadata);
  const legSports = pick?.['legSports'];
  if (isParlayTicket(metadata) && (!Array.isArray(legSports) || legSports.length === 0)) {
    return 'unknown';
  }
  const named = [
    ...(Array.isArray(legSports) ? (legSports as unknown[]).map((sport) => sport ?? '') : []),
    pick?.['sport'],
    asRecord(pick?.['participantResolution'])?.['sportId'],
  ]
    .filter((sport) => sport !== undefined && sport !== null)
    .map((sport) => (typeof sport === 'string' ? sport.trim().toUpperCase() : ''));
  if (named.length === 0) return 'unknown';
  const untested = named.find((sport) => !OFFICIAL_PICK_SPORTS.includes(sport));
  return untested === undefined ? null : untested || 'unknown';
}

/** Refuses an official pick in a sport that isn't open for them. */
export function assertOfficialSportTested(metadata: unknown): void {
  const untestedSport = findUntestedOfficialSport(metadata);
  if (untestedSport !== null) {
    throw new ApiError(
      403,
      'OFFICIAL_PICK_SPORT_NOT_TESTED',
      `Official picks are not open for this sport yet (${untestedSport}). Choose Track Only and submit again.`,
    );
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
