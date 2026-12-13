import {
  admittedUrl,
  parseRightsPolicy,
  type RightsPolicy,
} from './art-rights.js';

export type ArtProvider = 'nhl' | 'espn';
export interface ArtParticipant {
  canonicalId: string;
  sport: string;
  league?: string;
  participantType: 'team' | 'player' | 'fighter';
  /** Provider mappings stored on this canonical row; never search results. */
  providerIds?: Partial<Record<ArtProvider, string>>;
  storedArtUrl?: string;
  /** When supplied by an art projection, must equal the canonical row id. */
  artParticipantId?: string;
  nameOnlyCandidate?: {
    provider: ArtProvider;
    providerId: string;
    name: string;
  };
}
export type ArtResolutionStatus =
  | 'valid-stored'
  | 'resolved'
  | 'unresolvable'
  | 'proposed-for-review';
export interface ArtResolution {
  status: ArtResolutionStatus;
  url?: string;
  provider: ArtProvider | 'stored' | 'none';
  providerId?: string;
  reason: string;
}

export function isDeadArtUrl(url: string | undefined): boolean {
  try {
    return !!url && new URL(url).hostname === 'cms.nhl.bamgrid.com';
  } catch {
    return false;
  }
}

const ESPN_LEAGUES: Readonly<Record<string, string>> = {
  NFL: 'nfl',
  WNBA: 'wnba',
  MMA: 'mma',
  NCAAF: 'ncaa',
  NBA: 'nba',
  MLB: 'mlb',
  NHL: 'nhl',
  NCAAB: 'ncaa',
};

/** Resolution admits a URL candidate, not validated image bytes. Use fetchAndCacheArt next. */
export function resolveParticipantArt(
  row: ArtParticipant,
  rightsPolicy: RightsPolicy,
): ArtResolution {
  parseRightsPolicy(rightsPolicy);
  const refuse = (reason: string): ArtResolution => ({
    status: 'unresolvable',
    provider: 'none',
    reason,
  });
  if (
    !row.canonicalId ||
    (row.artParticipantId !== undefined &&
      row.artParticipantId !== row.canonicalId)
  )
    return refuse('Art participant id does not match canonical id');
  if (
    row.storedArtUrl &&
    !isDeadArtUrl(row.storedArtUrl) &&
    admittedUrl(row.storedArtUrl, rightsPolicy)
  )
    return {
      status: 'valid-stored',
      url: row.storedArtUrl,
      provider: 'stored',
      reason: 'Stored URL admitted; image validation still required',
    };

  const league = (row.league ?? row.sport).toUpperCase();
  const provider: ArtProvider =
    league === 'NHL' && row.participantType === 'player' ? 'nhl' : 'espn';
  const providerId = row.providerIds?.[provider];
  if (providerId !== undefined) {
    if (!/^[1-9][0-9]*$/.test(providerId))
      return refuse('Invalid stored provider id');
    let url: string | undefined;
    if (provider === 'nhl')
      url = `https://assets.nhle.com/mugs/nhl/latest/${providerId}.png`;
    else if (row.participantType === 'team' && ESPN_LEAGUES[league])
      url = `https://a.espncdn.com/i/teamlogos/${ESPN_LEAGUES[league]}/500/${providerId}.png`;
    else if (
      (row.participantType === 'player' &&
        ['NFL', 'WNBA', 'MMA'].includes(league)) ||
      (row.participantType === 'fighter' && league === 'MMA')
    )
      url = `https://a.espncdn.com/i/headshots/${league.toLowerCase()}/players/full/${providerId}.png`;
    if (!url) return refuse('Unsupported league or participant type');
    if (!admittedUrl(url, rightsPolicy))
      return refuse('Rights policy refuses provider URL');
    return {
      status: 'resolved',
      url,
      provider,
      providerId,
      reason:
        'Stored provider mapping on canonical row; image validation still required',
    };
  }
  if (row.nameOnlyCandidate)
    return {
      status: 'proposed-for-review',
      provider: row.nameOnlyCandidate.provider,
      providerId: row.nameOnlyCandidate.providerId,
      reason: 'Name-only candidate is not bound to the canonical participant',
    };
  return refuse('No stored provider mapping or admitted stored URL');
}
