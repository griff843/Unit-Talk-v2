import { parseRightsPolicy, type RightsPolicy } from './art-rights.js';
import {
  isDeadArtUrl,
  resolveParticipantArt,
  type ArtParticipant,
  type ArtResolution,
  type ArtResolutionStatus,
} from './resolvers.js';

export type ArtCoverageCounts = Record<ArtResolutionStatus, number> & {
  total: number;
  deadHostAbsent: number;
};
const counts = (): ArtCoverageCounts => ({
  total: 0,
  'valid-stored': 0,
  resolved: 0,
  unresolvable: 0,
  'proposed-for-review': 0,
  deadHostAbsent: 0,
});
export interface ArtCoverageReport {
  rightsPolicy: RightsPolicy;
  total: ArtCoverageCounts;
  bySport: Record<string, ArtCoverageCounts>;
  byParticipantType: Record<string, ArtCoverageCounts>;
  bySportAndParticipantType: Record<string, Record<string, ArtCoverageCounts>>;
  proposedForReview: {
    canonicalId: string;
    sport: string;
    participantType: ArtParticipant['participantType'];
    candidate: ArtParticipant['nameOnlyCandidate'];
    resolution: ArtResolution;
  }[];
}

/** Offline resolution coverage; resolved counts do not assert successful image validation. */
export function summarizeArtCoverage(
  rows: readonly ArtParticipant[],
  rightsPolicy: RightsPolicy,
): ArtCoverageReport {
  parseRightsPolicy(rightsPolicy);
  const bySport = Object.create(null) as Record<string, ArtCoverageCounts>;
  const byParticipantType = Object.create(null) as Record<
    string,
    ArtCoverageCounts
  >;
  const bySportAndParticipantType = Object.create(
    null,
  ) as ArtCoverageReport['bySportAndParticipantType'];
  const report: ArtCoverageReport = {
    rightsPolicy,
    total: counts(),
    bySport,
    byParticipantType,
    bySportAndParticipantType,
    proposedForReview: [],
  };
  for (const row of rows) {
    const resolution = resolveParticipantArt(row, rightsPolicy);
    const sportTypes = (bySportAndParticipantType[row.sport] ??= Object.create(
      null,
    ) as Record<string, ArtCoverageCounts>);
    for (const group of [
      report.total,
      (bySport[row.sport] ??= counts()),
      (byParticipantType[row.participantType] ??= counts()),
      (sportTypes[row.participantType] ??= counts()),
    ]) {
      group.total++;
      group[resolution.status]++;
      if (isDeadArtUrl(row.storedArtUrl)) group.deadHostAbsent++;
    }
    if (resolution.status === 'proposed-for-review')
      report.proposedForReview.push({
        canonicalId: row.canonicalId,
        sport: row.sport,
        participantType: row.participantType,
        candidate: row.nameOnlyCandidate,
        resolution,
      });
  }
  return report;
}

/** Explicit JSON projection shape for SELECT-only exports; no database schema coupling. */
export function parseArtParticipants(value: unknown): ArtParticipant[] {
  if (!Array.isArray(value))
    throw new Error('Input must be an array of participant rows');
  for (const row of value) {
    if (
      !row ||
      typeof row !== 'object' ||
      typeof row.canonicalId !== 'string' ||
      !row.canonicalId ||
      typeof row.sport !== 'string' ||
      !row.sport ||
      !['team', 'player', 'fighter'].includes(row.participantType)
    )
      throw new Error('Invalid canonical participant row');
    for (const key of ['league', 'storedArtUrl', 'artParticipantId'])
      if (row[key] !== undefined && typeof row[key] !== 'string')
        throw new Error(`Invalid ${key}`);
    if (
      row.providerIds !== undefined &&
      (!row.providerIds ||
        typeof row.providerIds !== 'object' ||
        Array.isArray(row.providerIds) ||
        Object.entries(row.providerIds).some(
          ([key, id]) =>
            !['nhl', 'espn'].includes(key) || typeof id !== 'string',
        ))
    )
      throw new Error('Invalid stored provider mappings');
    const candidate = row.nameOnlyCandidate;
    if (
      candidate !== undefined &&
      (!candidate ||
        typeof candidate !== 'object' ||
        !['nhl', 'espn'].includes(candidate.provider) ||
        typeof candidate.providerId !== 'string' ||
        typeof candidate.name !== 'string')
    )
      throw new Error('Invalid name-only candidate');
  }
  return value as ArtParticipant[];
}
