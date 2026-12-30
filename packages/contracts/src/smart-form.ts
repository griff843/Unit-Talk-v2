import { readDeliveryAudience } from './delivery-audience.js';

export const smartFormDistributionModes = ['track-only', 'delivery-eligible'] as const;

export type SmartFormDistributionMode = (typeof smartFormDistributionModes)[number];

export interface CanonicalParticipantIdentity {
  participantId: string;
  displayName: string;
  participantType: 'team' | 'player' | 'competitor';
  teamId?: string | null;
}

export interface CanonicalParticipantResolution {
  resolution: 'canonical';
  sportId: string;
  eventId?: string | null;
  eventName?: string | null;
  away?: CanonicalParticipantIdentity | null;
  home?: CanonicalParticipantIdentity | null;
  team?: CanonicalParticipantIdentity | null;
  player?: CanonicalParticipantIdentity | null;
  /**
   * WORK-2026110802: a player entered by hand alongside canonical teams, whose identity is
   * UNVERIFIED: a bounded name search of the reference catalog found no canonical match, which
   * is not proof that the catalog lacks the player (the search does not fold accents, for one).
   * Structured team fallback only (`eventId` null, team sports), mutually exclusive with
   * `player`, and Track Only only. The server refuses a name that resolves, or may resolve, to
   * a canonical player it can retrieve.
   */
  manualPlayer?: ManualPlayerCoverageGap | null;
}

/**
 * Player provenance the server stamps on pick metadata when `manualPlayer` is used: the
 * player's identity is unverified (no canonical match from a bounded name search), not proved
 * absent from the catalog.
 */
export const manualPlayerProvenance = 'manual-unverified-identity' as const;

/**
 * LEGACY. The provenance stamped on manual-player picks before the unverified-identity wording.
 * It overstated the evidence (catalog absence was never proved) and is no longer written, but
 * stored rows keep it, so every guard must still treat it exactly like `manualPlayerProvenance`.
 */
export const legacyManualPlayerProvenance = 'manual-coverage-gap' as const;

/** Every provenance value that marks a manual, unverified player: current and legacy. */
export const manualPlayerProvenances = [manualPlayerProvenance, legacyManualPlayerProvenance] as const;

export type ManualPlayerProvenance = (typeof manualPlayerProvenances)[number];

/** True for the current AND the legacy manual-player provenance. */
export function isManualPlayerProvenance(value: unknown): value is ManualPlayerProvenance {
  return (manualPlayerProvenances as readonly unknown[]).includes(value);
}

/** The `manualPlayer.reason` the server persists: the identity is unverified. */
export const manualPlayerReason = 'unverified-identity' as const;

/**
 * LEGACY `manualPlayer.reason`, shared in spelling with the whole-manual resolution's
 * `canonical-coverage-gap` (which is unchanged). Accepted on a request so a form built before
 * the rewording keeps working, but the server always persists `manualPlayerReason`.
 */
export const legacyManualPlayerReason = 'canonical-coverage-gap' as const;

// WORK-2026110802: the Smart Form's player-prop market key for a (sport, stat type), shared so
// the API can require a manual player's `market` to be EXACTLY the key the form builds rather
// than any `player.`-prefixed string. This is a copy of the table in
// apps/smart-form/lib/form-utils.ts (`resolvePlayerPropMarketKey`), which cannot import runtime
// values from this package (its `.js` re-exports break `next build`); a smart-form unit test
// pins the two to the same output for every sport and stat type.
// Legacy flat map, keyed by stat name only. It is consulted ONLY for sports that
// have no entry in SPORT_PLAYER_PROP_MARKET_KEYS, so a stat name shared across
// sports (Points, Assists) can never leak one sport's market onto another.
const LEGACY_PLAYER_PROP_MARKET_KEYS: Readonly<Record<string, string>> = {
  // NBA / basketball
  points: 'player.points',
  rebounds: 'player.rebounds',
  assists: 'player.assists',
  threes: 'player.threes',
  steals: 'player.steals',
  blocks: 'player.blocks',
  turnovers: 'player.turnovers',
  'points + rebounds + assists': 'player.pra',
  'points + rebounds': 'player.points_rebounds',
  'points + assists': 'player.points_assists',
  'rebounds + assists': 'player.rebounds_assists',
  // MLB / baseball
  hits: 'player.hits',
  'home runs': 'player.home_runs',
  rbi: 'player.rbi',
  walks: 'player.walks',
  'total bases': 'player.total_bases',
  singles: 'player.singles',
  doubles: 'player.doubles',
  triples: 'player.triples',
  'hits + runs + rbis': 'player.hits_runs_rbis',
  'earned runs': 'player.earned_runs',
  'hits allowed': 'player.hits_allowed',
  'pitcher outs': 'player.pitcher_outs',
  'pitching strikeouts': 'player.pitching_strikeouts',
  'pitching innings pitched': 'player.pitching_innings_pitched',
  strikeouts: 'player.strikeouts',
  // NHL / hockey
  goals: 'player.goals',
  'shots on goal': 'player.shots',
  'blocked shots': 'player.blocked_shots',
  saves: 'player.saves',
  'penalty minutes': 'player.pim',
  // NFL / football
  'passing yards': 'player.passing_yards',
  'passing touchdowns': 'player.passing_touchdowns',
  'passing attempts': 'player.passing_attempts',
  'rushing yards': 'player.rushing_yards',
  'rushing attempts': 'player.rushing_attempts',
  'rush + rec yards': 'player.rush_rec_yards',
  'receiving yards': 'player.receiving_yards',
  receptions: 'player.receptions',
  touchdowns: 'player.touchdowns',
  tackles: 'player.tackles',
  interceptions: 'player.interceptions',
};

const PP_BASKETBALL_STAT_TYPE_MARKET_KEYS: Readonly<Record<string, string>> = {
  points: 'player.points',
  rebounds: 'player.rebounds',
  assists: 'player.assists',
  threes: 'player.threes',
  steals: 'player.steals',
  blocks: 'player.blocks',
  turnovers: 'player.turnovers',
  'points + rebounds + assists': 'player.pra',
  'points + rebounds': 'player.points_rebounds',
  'points + assists': 'player.points_assists',
  'rebounds + assists': 'player.rebounds_assists',
};

// Production market_types ids (player_fgm_ou, player_ftm_ou, player_minutes_ou,
// player_plus_minus_ou). sport_market_type_availability lists them for NBA and
// WNBA only, so NCAAB deliberately does not receive them. stat_types names are
// "Plus Minus" (NBA) and "Plus/Minus" (NHL).
const NBA_WNBA_PP_BASKETBALL_STAT_TYPE_MARKET_KEYS: Readonly<Record<string, string>> = {
  ...PP_BASKETBALL_STAT_TYPE_MARKET_KEYS,
  'field goals made': 'player_fgm_ou',
  'free throws made': 'player_ftm_ou',
  'minutes played': 'player_minutes_ou',
  'plus minus': 'player_plus_minus_ou',
  'plus/minus': 'player_plus_minus_ou',
  // Over 0.5 is Yes, under 0.5 is No.
  'double-double': 'player_double_double',
  'triple-double': 'player_triple_double',
};

const PP_COLLEGE_FOOTBALL_STAT_TYPE_MARKET_KEYS: Readonly<Record<string, string>> = {
  'passing yards': 'player.passing_yards',
  'passing touchdowns': 'player.passing_touchdowns',
  'passing attempts': 'player.passing_attempts',
  'rushing yards': 'player.rushing_yards',
  'rushing attempts': 'player.rushing_attempts',
  'rush + rec yards': 'player.rush_rec_yards',
  'receiving yards': 'player.receiving_yards',
  receptions: 'player.receptions',
  touchdowns: 'player.touchdowns',
  interceptions: 'player.interceptions',
};

// player_sacks_ou is available for NFL only. Plain "Tackles" is still read from forms already
// open, but no longer offered: it doesn't say solo or combined, so it settles by hand.
const PP_NFL_STAT_TYPE_MARKET_KEYS: Readonly<Record<string, string>> = {
  ...PP_COLLEGE_FOOTBALL_STAT_TYPE_MARKET_KEYS,
  tackles: 'player.tackles',
  'solo tackles': 'player.solo_tackles',
  'assisted tackles': 'player.assisted_tackles',
  'tackles + assists': 'player.tackles_assists',
  sacks: 'player_sacks_ou',
};

const SPORT_PLAYER_PROP_MARKET_KEYS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  NBA: NBA_WNBA_PP_BASKETBALL_STAT_TYPE_MARKET_KEYS,
  WNBA: NBA_WNBA_PP_BASKETBALL_STAT_TYPE_MARKET_KEYS,
  NCAAB: PP_BASKETBALL_STAT_TYPE_MARKET_KEYS,
  NFL: PP_NFL_STAT_TYPE_MARKET_KEYS,
  NCAAF: PP_COLLEGE_FOOTBALL_STAT_TYPE_MARKET_KEYS,
  MLB: {
    hits: 'player.hits',
    'home runs': 'player.home_runs',
    rbi: 'player.rbi',
    // MLB Runs is deliberately absent: production market_types has no canonical id
    // for it, so it is refused explicitly rather than given an invented key.
    walks: 'player.walks',
    'total bases': 'player.total_bases',
    singles: 'player.singles',
    doubles: 'player.doubles',
    triples: 'player.triples',
    'hits + runs + rbis': 'player.hits_runs_rbis',
    'earned runs': 'player.earned_runs',
    'hits allowed': 'player.hits_allowed',
    'pitcher outs': 'player.pitcher_outs',
    'pitching strikeouts': 'player.pitching_strikeouts',
    'pitching innings pitched': 'player.pitching_innings_pitched',
    strikeouts: 'player.strikeouts',
  },
  NHL: {
    goals: 'player.goals',
    // Hockey points are goals + assists: production id player_hockey_points_ou,
    // never the basketball player.points key.
    points: 'player_hockey_points_ou',
    // Production shares player_assists_ou across NHL and NBA (NHL availability row).
    assists: 'player.assists',
    'shots on goal': 'player.shots',
    'blocked shots': 'player.blocked_shots',
    saves: 'player.saves',
    'penalty minutes': 'player.pim',
    'goals against': 'player_goals_against_ou',
    'save percentage': 'player_save_pct_ou',
    'plus/minus': 'player_plus_minus_ou',
    'plus minus': 'player_plus_minus_ou',
  },
};

/**
 * Sport-aware stat type -> Smart Form player-prop market key, exactly as the form resolves it.
 * Returns null when the stat type is not mapped.
 */
export function resolveSmartFormPlayerPropMarketKey(
  sport: string | null | undefined,
  statType: string | null | undefined,
): string | null {
  const stat = (statType ?? '').trim().toLowerCase();
  if (!stat) {
    return null;
  }
  const sportTable = SPORT_PLAYER_PROP_MARKET_KEYS[(sport ?? '').trim().toUpperCase()];
  if (sportTable) {
    return sportTable[stat] ?? null;
  }
  return LEGACY_PLAYER_PROP_MARKET_KEYS[stat] ?? null;
}

/** Every player-prop market key the Smart Form can build for a sport. */
export function smartFormPlayerPropMarketKeysForSport(sport: string | null | undefined): string[] {
  const sportTable = SPORT_PLAYER_PROP_MARKET_KEYS[(sport ?? '').trim().toUpperCase()];
  return [...new Set(Object.values(sportTable ?? LEGACY_PLAYER_PROP_MARKET_KEYS))];
}

/** Every stat type named in the tables (lower case), for parity tests. */
export function smartFormPlayerPropStatTypes(): string[] {
  const stats = new Set(Object.keys(LEGACY_PLAYER_PROP_MARKET_KEYS));
  for (const table of Object.values(SPORT_PLAYER_PROP_MARKET_KEYS)) {
    for (const stat of Object.keys(table)) stats.add(stat);
  }
  return [...stats];
}

/** Sports with their own table, for parity tests. */
export const smartFormPlayerPropSports: readonly string[] = Object.keys(SPORT_PLAYER_PROP_MARKET_KEYS);

/**
 * A manually entered player with an unverified identity (the name keeps its historical
 * "coverage gap" spelling; renaming exported types is not part of the rewording). Stored rows
 * written before the rewording carry the legacy reason.
 */
export interface ManualPlayerCoverageGap {
  displayName: string;
  canonicalParticipantId: null;
  reason: typeof manualPlayerReason | typeof legacyManualPlayerReason;
  /**
   * The operator's confirmation that the player is none of the catalog candidates the API
   * listed in its 409 `SMART_FORM_MANUAL_PLAYER_CONFIRMATION_REQUIRED` response. The API
   * recomputes the candidates and accepts only when this is exactly their participant ids.
   */
  confirmedNotCandidates?: string[];
}

/** Error code of the 409 asking the operator to rule out catalog candidates. */
export const manualPlayerConfirmationRequiredCode = 'SMART_FORM_MANUAL_PLAYER_CONFIRMATION_REQUIRED' as const;

/** At most this many candidates are listed (and must be confirmed). */
export const manualPlayerMaxCandidates = 5;

/** One catalog player the operator must rule out before an unverified player is recorded. */
export interface ManualPlayerCandidate {
  participantId: string;
  displayName: string;
  teamId: string | null;
  /** The team's name when it is one of the submitted matchup's two sides, else null. */
  teamName: string | null;
}

/** `details` of the 409 confirmation-required error. */
export interface ManualPlayerConfirmationDetails {
  candidates: ManualPlayerCandidate[];
}

/**
 * Server-written audit record on a manual-player pick (`metadata.manualPlayerReview`); any
 * client value is overwritten. `operatorConfirmed` is true when candidates were listed and the
 * operator confirmed the player is none of them; `rejectedCandidates` are those candidates.
 * `searchedName` is the name the bounded catalog search was run on, and `identity` records
 * what that search established: no canonical match, so the identity is unverified. Rows
 * written before these two fields existed lack them.
 */
export interface ManualPlayerReview {
  operatorConfirmed: boolean;
  rejectedCandidates: Array<{ participantId: string; displayName: string }>;
  searchedName?: string;
  identity?: 'unverified-no-canonical-match';
}

export interface ManualParticipantResolution {
  resolution: 'manual';
  sportId: string;
  eventId: null;
  manualOverride: true;
  reason: 'canonical-coverage-gap';
  enteredEventName: string;
  enteredParticipants: Array<{
    role: 'away' | 'home' | 'competitor' | 'team' | 'player';
    displayName: string;
    canonicalParticipantId: null;
  }>;
}

export type SmartFormParticipantResolution =
  | CanonicalParticipantResolution
  | ManualParticipantResolution;

export interface SmartFormSubmissionMetadata extends Record<string, unknown> {
  distributionMode: SmartFormDistributionMode;
  participantResolution: SmartFormParticipantResolution;
}

export function readSmartFormDistributionMode(
  metadata: Record<string, unknown> | null | undefined,
): SmartFormDistributionMode | null {
  const value = metadata?.['distributionMode'];
  return value === 'track-only' || value === 'delivery-eligible' ? value : null;
}

export function isTrackOnlyPickMetadata(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return readSmartFormDistributionMode(metadata) === 'track-only';
}

// ---------------------------------------------------------------------------
// UTV2-1923: human capper delivery authorization
// ---------------------------------------------------------------------------

/**
 * The server's recorded answer to "may this capper's pick be delivered to
 * members?", written onto the pick's metadata at submit time and never
 * accepted from a client. An authorized pick is delivered immediately; no
 * per-pick operator approval stands between a human capper and members.
 *
 * `cappers.active` and generic `cappers.metadata` are explicitly NOT
 * authorization: an active capper is one who may submit, which is a different
 * question from one whose picks may reach members. Authorization is an
 * explicit, server-side, deploy-set allow-list, and an empty or unset
 * allow-list authorizes nobody.
 */
export const humanCapperDeliveryAuthorizationVersion = 'human-capper-delivery/v1';

export const humanCapperDeliveryRefusalReasons = [
  /** The allow-list is unset or empty — the fail-closed default. */
  'allowlist-unset',
  /** The allow-list is populated and this capper is not on it. */
  'capper-not-allowlisted',
  /** The submission carried no authenticated capper identity. */
  'no-capper-identity',
  /** The deployment posture does not admit human capper delivery at all. */
  'human-delivery-posture-off',
  /**
   * The capper asked for Track Only, or declared no mode at all. Delivery is
   * never authorized for a pick nobody asked to deliver, whatever the
   * allow-list says (WORK-2026092802).
   */
  'track-only-requested',
] as const;
export type HumanCapperDeliveryRefusalReason =
  (typeof humanCapperDeliveryRefusalReasons)[number];

export interface HumanCapperDeliveryAuthorization {
  audience?: import('./delivery-audience.js').DeliveryAudience;
  version: typeof humanCapperDeliveryAuthorizationVersion;
  decision: 'authorized' | 'refused';
  /** The canonical capper identity the decision was made about, if any. */
  capperId: string | null;
  /** Present only on a refusal — why delivery was not authorized. */
  reason?: HumanCapperDeliveryRefusalReason;
  /** Which server-side control supplied the answer, for auditability. */
  authority: 'server-allowlist';
  /** The env var the allow-list was read from. Never its contents. */
  allowlistSource: string;
  decidedAt: string;
}

/** The metadata key the authorization record is written to. */
export const humanCapperDeliveryAuthorizationKey = 'deliveryAuthorization';

/**
 * Read a well-formed authorization record off pick metadata.
 *
 * Returns null for anything that is not a complete, current-version record.
 * Every caller that grants delivery must require `decision === 'authorized'`
 * from this function — a malformed or absent record must never read as
 * permission.
 */
export function readHumanCapperDeliveryAuthorization(
  metadata: Record<string, unknown> | null | undefined,
): HumanCapperDeliveryAuthorization | null {
  const raw = metadata?.[humanCapperDeliveryAuthorizationKey];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }

  const record = raw as Record<string, unknown>;
  if (record['version'] !== humanCapperDeliveryAuthorizationVersion) {
    return null;
  }
  if (record['decision'] !== 'authorized' && record['decision'] !== 'refused') {
    return null;
  }
  if (record['authority'] !== 'server-allowlist') {
    return null;
  }
  if (typeof record['decidedAt'] !== 'string') {
    return null;
  }

  return raw as HumanCapperDeliveryAuthorization;
}

/**
 * Whether this pick's metadata carries a server decision authorizing delivery.
 * This is the ONLY predicate any delivery path may use to answer that question.
 */
export function isHumanCapperDeliveryAuthorized(
  metadata: Record<string, unknown> | null | undefined,
): boolean {
  return readHumanCapperDeliveryAuthorization(metadata)?.decision === 'authorized';
}

// ---------------------------------------------------------------------------
// WORK-2026092901: which picks a member surface may show
// ---------------------------------------------------------------------------

/**
 * Lifecycle states in which an official pick is visible to members.
 *
 * `posted` is the only active state: a pick reaches it solely through the
 * worker's confirmed delivery (`confirmDeliveryAtomic`, queued -> posted with
 * its receipt), so a pick the kill switch is still holding at `queued` is not
 * shown -- a member surface must never publish what the channel has not.
 * `settled` is the public settled record (membership contract §3.3).
 */
export const memberVisibleOfficialPickStatuses = ['posted', 'settled'] as const;
export type MemberVisibleOfficialPickStatus = (typeof memberVisibleOfficialPickStatuses)[number];

export function isMemberVisibleOfficialPickStatus(
  value: unknown,
): value is MemberVisibleOfficialPickStatus {
  return (
    typeof value === 'string' &&
    (memberVisibleOfficialPickStatuses as readonly string[]).includes(value)
  );
}

/**
 * Whether a pick is an official pick a member surface may show.
 *
 * All three conditions are required, and each is a server-recorded fact, never
 * a client claim:
 *   1. the capper asked for delivery (`distributionMode: delivery-eligible`),
 *      so a Track Only pick can never qualify;
 *   2. the server authorized that delivery (`deliveryAuthorization.decision`
 *      is `authorized`, read through the one strict reader) -- fixtures, test
 *      harness picks and historical scanner rows carry no such record;
 *   3. the pick is in a member-visible lifecycle state.
 */
export function isMemberVisibleOfficialPick(pick: {
  status: string;
  metadata: Record<string, unknown> | null | undefined;
}): boolean {
  if (!isMemberVisibleOfficialPickStatus(pick.status)) {
    return false;
  }
  if (readSmartFormDistributionMode(pick.metadata) !== 'delivery-eligible') {
    return false;
  }
  return isHumanCapperDeliveryAuthorized(pick.metadata);
}

// ---------------------------------------------------------------------------
// UTV2-1923 (destination routing): the capper's own Discord destination
// ---------------------------------------------------------------------------

/**
 * Version tag for the `cappers.metadata.discord` record.
 *
 * PM-ratified V1 storage: the existing `public.cappers.metadata` JSON column,
 * under a `discord` block. No new table, no migration.
 *
 * ```json
 * { "discord": { "guildId": "...", "picksChannelId": "...", "discussionChannelId": "..." } }
 * ```
 *
 * `picksChannelId` is that capper's picks-only destination and is the ONLY key
 * an official delivery may route to. `discussionChannelId` is the capper's
 * community / Capper Space destination and must never receive an official
 * pick — it is carried here solely so the two can be compared and a
 * misconfiguration that points them at the same place can be refused.
 */
export const capperDiscordRoutingVersion = 'capper-discord-routing/v1';

export const capperDiscordRoutingRefusalReasons = [
  /** No `cappers` row for this capper identity at all. */
  'capper-row-missing',
  /** The row exists but `metadata` is not a JSON object. */
  'capper-metadata-not-an-object',
  /** The row carries no `discord` block — the capper is simply not mapped. */
  'discord-routing-absent',
  /** A `discord` key exists but is not a JSON object. */
  'discord-routing-not-an-object',
  /** `guildId` missing, or not a Discord snowflake. */
  'guild-id-missing-or-malformed',
  /** `picksChannelId` missing, or not a Discord snowflake. */
  'picks-channel-missing-or-malformed',
  /** `discussionChannelId` present but not a Discord snowflake. */
  'discussion-channel-malformed',
  /** The two are configured to the same destination — refuse both. */
  'picks-channel-is-discussion-channel',
  'audience-unrecognized',
] as const;
export type CapperDiscordRoutingRefusalReason =
  (typeof capperDiscordRoutingRefusalReasons)[number];

export interface CapperDiscordRouting {
  audience: import('./delivery-audience.js').DeliveryAudience;
  version: typeof capperDiscordRoutingVersion;
  guildId: string;
  picksChannelId: string;
  /** Null when the capper has no separate discussion destination configured. */
  discussionChannelId: string | null;
}

export type CapperDiscordRoutingResult =
  | { ok: true; routing: CapperDiscordRouting }
  | { ok: false; reason: CapperDiscordRoutingRefusalReason };

/**
 * A Discord snowflake as it appears in configuration: a decimal id, 17–20
 * digits. Deliberately strict — an id with surrounding whitespace, a channel
 * *name*, a mention (`<#123>`) or a URL is malformed configuration, and
 * malformed configuration must fail closed rather than be repaired into
 * something plausible.
 */
export function isDiscordSnowflake(value: unknown): value is string {
  return typeof value === 'string' && /^\d{17,20}$/.test(value);
}

/**
 * Parse a capper's Discord routing out of its canonical `cappers.metadata`.
 *
 * Every exit is either a complete, valid routing or a NAMED refusal. There is
 * no partial success and no defaulting: a record missing `guildId`, carrying a
 * channel name where an id belongs, or pointing picks and discussion at the
 * same destination is refused, not repaired. `metadata` absent entirely is the
 * ordinary unmapped case and is refused the same way.
 *
 * Pass `null` for `metadata` when the `cappers` row itself was not found.
 */
export function readCapperDiscordRouting(
  metadata: unknown,
  options?: { rowFound?: boolean },
): CapperDiscordRoutingResult {
  if (options?.rowFound === false) {
    return { ok: false, reason: 'capper-row-missing' };
  }
  if (metadata === null || metadata === undefined) {
    return { ok: false, reason: 'capper-metadata-not-an-object' };
  }
  if (typeof metadata !== 'object' || Array.isArray(metadata)) {
    return { ok: false, reason: 'capper-metadata-not-an-object' };
  }

  const raw = (metadata as Record<string, unknown>)['discord'];
  if (raw === undefined || raw === null) {
    return { ok: false, reason: 'discord-routing-absent' };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'discord-routing-not-an-object' };
  }

  const block = raw as Record<string, unknown>;
  const audience = readDeliveryAudience(block['audience']);
  if (audience === null) return { ok: false, reason: 'audience-unrecognized' };
  if (!isDiscordSnowflake(block['guildId'])) {
    return { ok: false, reason: 'guild-id-missing-or-malformed' };
  }
  if (!isDiscordSnowflake(block['picksChannelId'])) {
    return { ok: false, reason: 'picks-channel-missing-or-malformed' };
  }

  const rawDiscussion = block['discussionChannelId'];
  let discussionChannelId: string | null = null;
  if (rawDiscussion !== undefined && rawDiscussion !== null) {
    if (!isDiscordSnowflake(rawDiscussion)) {
      return { ok: false, reason: 'discussion-channel-malformed' };
    }
    discussionChannelId = rawDiscussion;
  }

  if (discussionChannelId !== null && discussionChannelId === block['picksChannelId']) {
    return { ok: false, reason: 'picks-channel-is-discussion-channel' };
  }

  return {
    ok: true,
    routing: {
      version: capperDiscordRoutingVersion,
      audience,
      guildId: block['guildId'],
      picksChannelId: block['picksChannelId'],
      discussionChannelId,
    },
  };
}

/**
 * The outbox-payload key carrying the destination the SERVER resolved at
 * enqueue time.
 *
 * The destination is pinned onto the row rather than re-derived at delivery
 * time for one reason: the row must deliver to the place that was authorized
 * when it was created. Re-reading `cappers.metadata` in the worker would mean
 * an edit made between enqueue and delivery silently redirected an
 * already-authorized pick, and a shared target map would mean every capper's
 * picks converged on one channel. Neither is acceptable, so the worker routes
 * from this and refuses when it is absent.
 */
export const pinnedDeliveryDestinationKey = 'deliveryDestination';

export interface PinnedDeliveryDestination {
  audience?: import('./delivery-audience.js').DeliveryAudience;
  version: typeof capperDiscordRoutingVersion;
  guildId: string;
  channelId: string;
  capperId: string;
  source: string;
}

/**
 * Read a pinned destination off an outbox payload. Returns null for anything
 * that is not a complete, current-version record — a malformed pin must read
 * as "no destination", never as a destination.
 */
export function readPinnedDeliveryDestination(
  payload: unknown,
): PinnedDeliveryDestination | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const raw = (payload as Record<string, unknown>)[pinnedDeliveryDestinationKey];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const record = raw as Record<string, unknown>;
  if (record['version'] !== capperDiscordRoutingVersion) return null;
  if (readDeliveryAudience(record['audience']) === null) return null;
  if (!isDiscordSnowflake(record['guildId'])) return null;
  if (!isDiscordSnowflake(record['channelId'])) return null;
  if (typeof record['capperId'] !== 'string' || record['capperId'].length === 0) return null;
  if (typeof record['source'] !== 'string' || record['source'].length === 0) return null;

  return raw as PinnedDeliveryDestination;
}
