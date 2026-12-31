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
 * 'unknown'. Smart Form names the sport twice, and both must be allowed.
 */
export function findUntestedOfficialSport(metadata: unknown): string | null {
  const pick = asRecord(metadata);
  const named = [pick?.['sport'], asRecord(pick?.['participantResolution'])?.['sportId']]
    .filter((sport) => sport !== undefined && sport !== null)
    .map((sport) => (typeof sport === 'string' ? sport.trim().toUpperCase() : ''));
  if (named.length === 0) return 'unknown';
  const untested = named.find((sport) => !OFFICIAL_PICK_SPORTS.includes(sport));
  return untested === undefined ? null : untested || 'unknown';
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}
