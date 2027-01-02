import { isParlayTicket, SELF_SETTLING_SPORTS } from '@unit-talk/contracts';
import { ApiError } from './errors.js';

/**
 * The sports whose official picks may be posted to members: every sport Smart Form offers
 * (Adavius, 2027-01-02). Taking one out closes it, and its picks can only be Track Only.
 *
 * Open does not mean that results are automatic: see `findHandSettledSport`. Changing this list is
 * a delivery change, and the deployment request must name it as one.
 */
export const OFFICIAL_PICK_SPORTS: readonly string[] = [
  'NBA', 'NFL', 'NHL', 'MLB', 'WNBA', 'NCAAF', 'NCAAB', 'MMA', 'SOCCER', 'TENNIS',
];

/** Null when a pick with this metadata may be official. Otherwise the sport that stops it, or 'unknown'. */
export function findUntestedOfficialSport(metadata: unknown): string | null {
  return findSportOutside(OFFICIAL_PICK_SPORTS, metadata);
}

/**
 * Null when this pick's result may be entered without a person. Otherwise the sport whose
 * results a person must still enter, or 'unknown'. One such leg holds a whole parlay.
 */
export function findHandSettledSport(metadata: unknown): string | null {
  return findSportOutside(SELF_SETTLING_SPORTS, metadata);
}

/**
 * Smart Form names the sport twice, and both must be in the list. A parlay names the sport of
 * every leg, and one outside the list decides for the ticket.
 */
function findSportOutside(sports: readonly string[], metadata: unknown): string | null {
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
  const outside = named.find((sport) => !sports.includes(sport));
  return outside === undefined ? null : outside || 'unknown';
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
