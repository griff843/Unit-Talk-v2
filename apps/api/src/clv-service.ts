import { isManualPlayerProvenance } from '@unit-talk/contracts';
import {
  chooseTrustedClose,
  closeAgeMs,
  closingPriceLabel,
  isAmericanPrice,
  isTrustedCloseTime,
  MAX_TRUSTED_PRICE_AGE_MS,
  parseStartTime,
} from '@unit-talk/db';
import { americanToImpliedProbability, type PublishedPickPosition } from '@unit-talk/domain';
import type {
  ClosingPriceCandidate,
  ClosingPriceRepository,
  EventParticipantRepository,
  EventRepository,
  EventRow,
  IMarketUniverseRepository,
  ParticipantRepository,
  PickRecord,
  ProviderOfferRecord,
  ProviderOfferRepository,
} from '@unit-talk/db';
import {
  chooseEventForPick,
  classifyMarketFamilyForGrading,
  comparePickDate,
  pickDateBounds,
  declaresPartialGameMoneyline,
  EVENT_ID_FROM_NAME,
  resolveGradingEvent,
  resolvePickParticipantId,
} from './grading-service.js';
import { normalizePickMarketKey } from './pick-market-key.js';
import { LIVE_SGO_KEY_BY_MARKET_TYPE_ID } from './live-sgo-keys.js';

// ── Closing-Source Hierarchy — INIT-4.3.1 ─────────────────────────────────────
// Version-controlled ranking of closing-source types. Lower rank = higher quality.
// isVerified=false means the source is a proxy, not an actual closing line.
// Rank 5 (opening_line_proxy) satisfies the fallback path but is NOT a verified source.

export const CLOSING_SOURCE_HIERARCHY_VERSION = '1' as const;

export type ClosingSourceType =
  | 'market_universe_provenance'  // rank 1: only in old settlements, no longer used (WORK-2026121554)
  | 'pinnacle_closing'            // rank 2: Pinnacle closing line from provider_offers
  | 'consensus_closing'           // rank 3: any closing line from provider_offers (non-Pinnacle)
  | 'market_universe_fallback';   // rank 4: only in old settlements, no longer used (WORK-2026121554)
  // opening_line_proxy (rank 5, unverified) was removed by INIT-4.3.2 — CLV now quarantines without a verified close

export interface ClosingSourceVerification {
  readonly sourceType: ClosingSourceType;
  readonly rank: 1 | 2 | 3 | 4;
  readonly isVerified: boolean;
  readonly hierarchyVersion: typeof CLOSING_SOURCE_HIERARCHY_VERSION;
  readonly providerKey: string;
}

const CLOSING_SOURCE_RANKS: Record<ClosingSourceType, { rank: 1 | 2 | 3 | 4; isVerified: boolean }> = {
  market_universe_provenance: { rank: 1, isVerified: true },
  pinnacle_closing:           { rank: 2, isVerified: true },
  consensus_closing:          { rank: 3, isVerified: true },
  market_universe_fallback:   { rank: 4, isVerified: true },
};

function makeClosingSourceVerification(
  sourceType: ClosingSourceType,
  providerKey: string,
): ClosingSourceVerification {
  const { rank, isVerified } = CLOSING_SOURCE_RANKS[sourceType];
  return { sourceType, rank, isVerified, hierarchyVersion: CLOSING_SOURCE_HIERARCHY_VERSION, providerKey };
}

/**
 * Returns true when the closing source is a fallback (rank >= 3).
 * Rank 1–2 are primary preferred sources; rank 3–4 are secondary fallback sources.
 * Per INIT-4.3.3, fallback source use must emit an AuditEvent at the call site.
 */
export function isCLVFallbackSource(v: ClosingSourceVerification): boolean {
  return v.rank >= 3;
}

// ── Closing-line internal shape ────────────────────────────────────────────────

/** Normalized closing-line shape accepted by CLV computation. */
interface ClosingLineLike {
  line: number | null;
  over_odds: number | null;
  under_odds: number | null;
  snapshot_at: string;
  provider_key: string;
}

/**
 * Resolved closing-line data exposed on CLVComputationOutcome when status='computed'.
 * Settlement service uses this to write pick_offer_snapshots with snapshot_kind='closing_for_clv'.
 * UTV2-1262: expose fields needed for canonical snapshot insert with full provenance.
 */
export interface ResolvedClosingLine {
  line: number | null;
  over_odds: number | null;
  under_odds: number | null;
  /** ISO timestamp of the closing snapshot — written as captured_at in pick_offer_snapshots. */
  snapshot_at: string;
  provider_key: string;
  provider_event_id: string;
  provider_market_key: string;
  provider_participant_id: string | null;
  /** Specific bookmaker (e.g. 'pinnacle') or null when consensus closing line was used. */
  bookmaker_key: string | null;
  /**
   * `PAIRED` when the close has a real price on both sides, `FALLBACK_SINGLE_SIDED` when only one
   * side is priced. Read from the close itself (WORK-2026121563 rule 2), never from a CLV result.
   */
  devig_mode: 'PAIRED' | 'FALLBACK_SINGLE_SIDED';
}

/** The parts of a saved price that decide and describe a close. */
type ClosingOffer = ClosingPriceCandidate & { line: number | null };

type ClvComparableOffer = ProviderOfferRecord & {
  provider_event_id: string;
  provider_market_key: string;
  snapshot_at: string;
};

export interface CLVResult {
  pickOdds: number;
  closingOdds: number;
  closingLine: number | null;
  closingSnapshotAt: string;
  clvRaw: number;
  clvPercent: number;
  beatsClosingLine: boolean;
  providerKey: string;
  /** WORK-2026121563 rule 8: the calculation that made this CLV. Readers count only version 2. */
  clvVersion: typeof CLV_CALCULATION_VERSION;
  /** Verified closing-source provenance — always present on a computed result (INIT-4.3.1). */
  closingSourceVerification: ClosingSourceVerification;
}

/**
 * WORK-2026121563 rule 8. Version 2: the closing chance minus the pick's chance, on the same side,
 * with the margin in both, at the pick's own line. Every CLV made by older code has no version.
 */
export const CLV_CALCULATION_VERSION = 2 as const;

export type CLVComputationStatus =
  | 'computed'
  | 'missing_pick_odds'
  | 'missing_selection_side'
  | 'missing_event_context'
  | 'missing_closing_line'
  // The last live price was seen too long before the start, so there is no trusted close.
  | 'stale_closing_line'
  | 'missing_priced_side'
  // WORK-2026121563 rule 4: the closing line differs from the pick's line.
  | 'closing_line_moved'
  // WORK-2026121563 rule 4: the pick or the close has no line, so they can't be compared.
  | 'line_unknown'
  | 'devig_failed'
  // WORK-2026110802: the pick's player was entered by hand with an unverified identity (current
  // or legacy provenance). No reference data backs that player, so no closing line can be
  // attributed to it and CLV is never computed -- not even when the typed name happens to
  // equal a catalog name.
  | 'manual_player_unverified_identity';
  // 'opening_line_fallback' removed by INIT-4.3.2 — CLV quarantines on missing close

export interface ClosingPriceEvidence {
  trusted: boolean;
  source: ClosingSourceType;
  snapshotAt: string;
  startsAt: string;
  ageMs: number;
}

export interface CLVComputationOutcome {
  result: CLVResult | null;
  status: CLVComputationStatus;
  resolvedMarketKey: string | null;
  availableMarkets: string[];
  /** Set whenever a closing source was resolved, even if CLV computation failed after (INIT-4.3.1). */
  closingSourceVerification?: ClosingSourceVerification;
  /** The closing price that was used, or the last one seen when it was too old to trust. */
  close?: ClosingPriceEvidence;
  /**
   * Raw closing line data for the pick_offer_snapshots write (UTV2-1262). Set when status is
   * 'computed', and also for 'closing_line_moved' and 'line_unknown' (WORK-2026121563 rule 6).
   */
  resolvedClosingLine?: ResolvedClosingLine;
  /** WORK-2026121563 rule 6: both lines, set whenever a trusted close was compared by line. */
  lineComparison?: { pickLine: number | null; closingLine: number | null };
}

/**
 * Pre-resolved event context for use in the graded-settlement path.
 * Passing this bypasses the internal event resolution in computeAndAttachCLV,
 * ensuring CLV uses the same event that grading resolved rather than re-resolving
 * by proximity (which can select a different, wrong event).
 */
export interface CLVPreResolvedContext {
  providerEventId: string;
  /** The game's start. Null when neither the game nor the pick has one: then nothing is a trusted close. */
  eventStartTime: string | null;
  participantExternalId: string | null;
  /** The picked team's home/away role. A moneyline or spread has no CLV without it. */
  participantSide?: 'home' | 'away' | null;
}

export interface ComputeAndAttachClvOptions {
  logger?: Pick<Console, 'warn'>;
  /** Skip internal event/participant resolution — use this context directly. */
  preResolvedContext?: CLVPreResolvedContext;
}

interface PickEventContext {
  providerEventId: string;
  /** The game's start. Null when neither the game nor the pick has one: then nothing is a trusted close. */
  eventStartTime: string | null;
  participantExternalId: string | null;
  /** The picked team's home/away role, for a moneyline or spread. */
  participantSide: 'home' | 'away' | null;
}

export async function computeAndAttachCLV(
  pick: PickRecord,
  repositories: {
    providerOffers: ProviderOfferRepository;
    participants: ParticipantRepository;
    events: EventRepository;
    eventParticipants: EventParticipantRepository;
    marketUniverse?: IMarketUniverseRepository;
    closingPrices?: ClosingPriceRepository;
  },
  options: ComputeAndAttachClvOptions = {},
): Promise<CLVResult | null> {
  const outcome = await computeCLVOutcome(pick, repositories, options);
  if (!outcome.result) {
    const logger = options.logger ?? console;
    logger.warn(
      {
        pickId: pick.id,
        market: pick.market,
        clvSkipReason: outcome.status,
        resolvedMarketKey: outcome.resolvedMarketKey,
        availableMarkets: outcome.availableMarkets,
      },
      'CLV computation skipped',
    );
  }
  return outcome.result;
}

/**
 * Picks whose saved `market_type_id` can't be used to find their closing price. NHL Points
 * (goals + assists) is saved with the basketball id `player_points_ou`, taken from the stat
 * name, and SGO's `points` means goals in hockey. NHL Goals is saved with no id at all.
 */
const CLOSING_PRICE_MARKET_KEYS: Record<string, string> = {
  player_hockey_points_ou: 'player_hockey_points_ou',
  'goals-all-game-ou': 'player_goals_ou',
};

// Market types where provider_offers rows are event-scoped (provider_participant_id = null).
// Mirrors the materializer's PARTICIPANT_FORBIDDEN_MARKET_TYPE_IDS check — CLV must use
// null participant when querying provider_offers for these markets, regardless of whether
// a participant is resolved from the pick.
const PARTICIPANT_FORBIDDEN_MARKET_TYPE_IDS = new Set([
  'game_total_ou',
  '1h_total_ou',
  '2h_total_ou',
]);

/**
 * SGO's names for the two full-game markets priced by team. Both are stored as one row per
 * game, from the home team's side: the home price as `over_odds`, the away price as
 * `under_odds`, and for a spread the home team's line. Other feeds store them differently, so
 * these are never looked up under a pick's own market name.
 */
const TEAM_SIDED_CLOSING_KEYS = {
  game_moneyline: 'points-all-game-ml',
  game_spread: 'points-all-game-sp',
} as const;

type TeamSidedFamily = keyof typeof TEAM_SIDED_CLOSING_KEYS;

/** The pick's family when it is a full-game moneyline or spread, as grading classifies it. */
function teamSidedFamily(pick: PickRecord): TeamSidedFamily | null {
  if (declaresPartialGameMoneyline(pick)) return null;
  const { family } = classifyMarketFamilyForGrading(normalizePickMarketKey(pick.market));
  return family === 'game_moneyline' || family === 'game_spread' ? family : null;
}

/**
 * Whether the pick's own team is home or away in this game, or null. The team is the one
 * grading settles the pick on. A team linked to both sides, or to neither, has no side.
 */
export async function resolvePickTeamSide(
  pick: PickRecord,
  eventId: string,
  repositories: { participants: ParticipantRepository; eventParticipants: EventParticipantRepository },
): Promise<'home' | 'away' | null> {
  if (!teamSidedFamily(pick)) return null;
  const teamId = await resolvePickParticipantId(pick, repositories, 'team');
  if (!teamId) return null;
  const roles = new Set(
    (await repositories.eventParticipants.listByEvent(eventId))
      .filter((link) => link.participant_id === teamId)
      .map((link) => link.role),
  );
  const [role] = roles;
  return roles.size === 1 && (role === 'home' || role === 'away') ? role : null;
}

function isEventScopedTotalPick(pick: PickRecord): boolean {
  const canonicalMarketKey = pick.market_type_id ?? pick.market;
  if (!PARTICIPANT_FORBIDDEN_MARKET_TYPE_IDS.has(canonicalMarketKey)) {
    return false;
  }

  // Historical data includes player props that were incorrectly tagged as game_total_ou.
  // Do not reinterpret an explicitly player-scoped pick as an event total merely because
  // its canonical market type drifted.
  const metadata = asRecord(pick.metadata);
  return !(
    pick.market.startsWith('player_') ||
    pick.participant_id ||
    readString(metadata, 'player') ||
    readString(metadata, 'playerId') ||
    readString(metadata, 'providerParticipantId')
  );
}

/** The feed's key for the pick's market, and whether its prices belong to the game rather than a player. */
async function resolveFeedMarket(
  pick: PickRecord,
  teamFamily: TeamSidedFamily | null,
  providerOffers: ProviderOfferRepository,
): Promise<{ providerMarketKey: string; eventScoped: boolean }> {
  // Translate canonical market_type_id (e.g. 'player_turnovers_ou') to the SGO
  // provider market key (e.g. 'turnovers-all-game-ou') via the alias table.
  // Falls back through pick.market for historical rows already submitted with
  // provider-native market keys or legacy display strings.
  const canonicalMarketKey =
    CLOSING_PRICE_MARKET_KEYS[pick.market] ?? pick.market_type_id ?? pick.market;
  const providerMarketKey = teamFamily
    ? TEAM_SIDED_CLOSING_KEYS[teamFamily]
    : (LIVE_SGO_KEY_BY_MARKET_TYPE_ID[canonicalMarketKey] ??
      (await providerOffers.resolveProviderMarketKey(canonicalMarketKey, 'sgo')) ??
      (canonicalMarketKey === pick.market
        ? null
        : await providerOffers.resolveProviderMarketKey(pick.market, 'sgo')) ??
      pick.market);

  // game_total_ou / 1h_total_ou / 2h_total_ou offers are event-scoped in provider_offers
  // (provider_participant_id = null), so never pass a participant ID for these markets —
  // the participant_id from a team-linked pick would produce zero rows from the offer lookup.
  return {
    providerMarketKey,
    eventScoped: teamFamily !== null || PARTICIPANT_FORBIDDEN_MARKET_TYPE_IDS.has(canonicalMarketKey),
  };
}

/**
 * The form names a game "Knicks @ Wizards" and the feed uses full team names, so a form pick can be
 * missed by name. Its verified teams find the game, by the rule that grades it. A player who was
 * not in that game simply has no prices there.
 */
async function resolveContextByTeams(
  pick: PickRecord,
  repositories: { participants: ParticipantRepository; events: EventRepository; eventParticipants: EventParticipantRepository },
): Promise<PickEventContext | null> {
  const isTotal = isEventScopedTotalPick(pick);
  const playerId = isTotal ? null : await resolveParticipantId(pick, repositories.participants);
  const player = playerId ? await repositories.participants.findById(playerId) : null;
  if (!isTotal && !player) return null;
  const { event } = await resolveGradingEvent(
    pick,
    playerId,
    classifyMarketFamilyForGrading(normalizePickMarketKey(pick.market)),
    repositories,
  );
  const context = event && eventScopedContextFromEvent(pick, event);
  return context ? { ...context, participantExternalId: player?.external_id ?? null } : null;
}

/** Where a pick's own prices are in the feed, and how it sits against them. */
export interface PickFeedPosition {
  /** Market keys and sides mean this only in this feed. */
  providerKey: 'sgo';
  providerEventId: string;
  providerMarketKey: string;
  providerParticipantId: string | null;
  startsAt: string | null;
  position: PublishedPickPosition;
}

/**
 * The same game, market, player and side that the closing price uses, so an update can never be
 * about a different bet. Null when any of them is not known for certain.
 */
export async function resolvePickFeedPosition(
  pick: PickRecord,
  repositories: {
    providerOffers: ProviderOfferRepository;
    participants: ParticipantRepository;
    events: EventRepository;
    eventParticipants: EventParticipantRepository;
  },
): Promise<PickFeedPosition | null> {
  if (isManualPlayerUnverifiedIdentityPick(pick) || !Number.isFinite(pick.odds ?? null)) return null;
  const teamFamily = teamSidedFamily(pick);
  const context =
    (await resolvePickEventContext(pick, repositories)) ??
    (teamFamily ? null : await resolveContextByTeams(pick, repositories));
  if (!context) return null;
  const { providerMarketKey, eventScoped } = await resolveFeedMarket(pick, teamFamily, repositories.providerOffers);
  // Only over/unders and the two team-priced markets are compared, and a player market needs its player.
  if (!teamFamily && !providerMarketKey.endsWith('-ou')) return null;
  if (!eventScoped && !context.participantExternalId) return null;
  const teamSide = context.participantSide === 'home' ? 'over' : context.participantSide === 'away' ? 'under' : null;
  const side = teamFamily ? teamSide : inferSelectionSide(pick.selection);
  if (!side) return null;
  return {
    providerKey: 'sgo',
    providerEventId: context.providerEventId,
    providerMarketKey,
    providerParticipantId: eventScoped ? null : context.participantExternalId,
    startsAt: context.eventStartTime,
    position: {
      marketType: teamFamily === 'game_moneyline' ? 'moneyline' : teamFamily === 'game_spread' ? 'spread' : eventScoped ? 'total' : 'player_prop',
      side,
      line: teamFamily === 'game_moneyline' ? null : readLine(pick.line),
      odds: pick.odds as number,
    },
  };
}

export async function computeCLVOutcome(
  pick: PickRecord,
  repositories: {
    providerOffers: ProviderOfferRepository;
    participants: ParticipantRepository;
    events: EventRepository;
    eventParticipants: EventParticipantRepository;
    marketUniverse?: IMarketUniverseRepository;
    closingPrices?: ClosingPriceRepository;
  },
  options: ComputeAndAttachClvOptions = {},
): Promise<CLVComputationOutcome> {
  // WORK-2026110802 MANUAL_PLAYER_CLV_EXCLUSION_START
  // First, before every resolution path (market-universe provenance, a caller's
  // pre-resolved context, and the metadata.player name fallback): a manual, unverified
  // player makes no provider-verified or CLV claim (docs/mission/intent.md, manual
  // fallback "claims neither provider verification nor CLV").
  if (isManualPlayerUnverifiedIdentityPick(pick)) {
    return {
      result: null,
      status: 'manual_player_unverified_identity',
      resolvedMarketKey: null,
      availableMarkets: [],
    };
  }
  // WORK-2026110802 MANUAL_PLAYER_CLV_EXCLUSION_END
  if (!Number.isFinite(pick.odds ?? null)) {
    return {
      result: null,
      status: 'missing_pick_odds',
      resolvedMarketKey: null,
      availableMarkets: [],
    };
  }

  const teamFamily = teamSidedFamily(pick);

  // For O/U markets, infer side before event resolution (cheap check).
  // For a moneyline or spread, defer side inference until after event context so we can
  // use the team's home/away role from event_participants.
  if (!teamFamily) {
    const selectionSide = inferSelectionSide(pick.selection);
    if (!selectionSide) {
      return {
        result: null,
        status: 'missing_selection_side',
        resolvedMarketKey: null,
        availableMarkets: [],
      };
    }

  }

  // A pick linked to a market_universe row names its own market. The row's saved closing
  // values are not used: the price is looked up in history, like any other.
  const linked = teamFamily ? null : await resolveLinkedMarket(pick, repositories);
  let found = linked ? await findClose(repositories, linked) : null;

  const eventContext: PickEventContext | null = options.preResolvedContext
    ? { ...options.preResolvedContext, participantSide: options.preResolvedContext.participantSide ?? null }
    : await resolvePickEventContext(pick, repositories);
  if (!eventContext && !found) {
    return {
      result: null,
      status: 'missing_event_context',
      resolvedMarketKey: null,
      availableMarkets: [],
    };
  }

  const { providerMarketKey: resolvedMarketKey, eventScoped } =
    await resolveFeedMarket(pick, teamFamily, repositories.providerOffers);

  let market: ClosingMarket | null = linked;
  if (eventContext && !found?.close.trusted) {
    const own: ClosingMarket = {
      providerEventId: eventContext.providerEventId,
      providerMarketKey: resolvedMarketKey,
      // Moneyline, spread and event-level total markets are event-scoped — use null participant.
      // Player-prop O/U markets are participant-scoped.
      providerParticipantId: eventScoped ? null : eventContext.participantExternalId,
      startsAt: eventContext.eventStartTime,
    };
    const ownFound = await findClose(repositories, own);
    if (ownFound && (!found || ownFound.close.trusted)) {
      found = ownFound;
      market = own;
    }
  }

  // Opening-line proxy path removed by INIT-4.3.2. CLV quarantines when no verified close exists.

  if (!found || !market) {
    const availableMarkets = eventContext
      ? await logMarketMismatchIfNeeded(
          pick,
          eventContext,
          repositories.providerOffers,
          options.logger,
        )
      : [];
    return {
      result: null,
      status: 'missing_closing_line',
      resolvedMarketKey,
      availableMarkets,
    };
  }

  if (!found.close.trusted) {
    return {
      result: null,
      status: 'stale_closing_line',
      resolvedMarketKey: market.providerMarketKey,
      availableMarkets: [],
      close: found.close,
    };
  }

  const { line: closingLine, close } = found;
  const sourceVerification = makeClosingSourceVerification(close.source, closingLine.provider_key);

  // Resolve final selection side for odds column mapping:
  // - O/U picks: 'over' or 'under' from selection string (already validated above)
  // - Moneyline and spread: 'home' role → 'over' column, 'away' role → 'under' column
  let resolvedSide: 'over' | 'under';
  if (teamFamily) {
    const participantSide = eventContext?.participantSide;
    if (!participantSide) {
      return {
        result: null,
        status: 'missing_selection_side',
        resolvedMarketKey,
        availableMarkets: [],
        closingSourceVerification: sourceVerification,
      };
    }
    resolvedSide = participantSide === 'home' ? 'over' : 'under';
  } else {
    resolvedSide = inferSelectionSide(pick.selection)!;
  }

  // The close as the pick sees it. A spread is stored with the home team's line, so the away
  // team's line is the opposite. The saved evidence below keeps the row as it was stored.
  const pickSideClose: ClosingLineLike =
    teamFamily === 'game_spread' && resolvedSide === 'under'
      ? { ...closingLine, line: oppositeLine(readLine(closingLine.line)) }
      : closingLine;

  const resolvedClosingLine: ResolvedClosingLine = {
    line: closingLine.line,
    over_odds: closingLine.over_odds,
    under_odds: closingLine.under_odds,
    snapshot_at: closingLine.snapshot_at,
    provider_key: closingLine.provider_key,
    provider_event_id: market.providerEventId,
    provider_market_key: market.providerMarketKey,
    provider_participant_id: market.providerParticipantId,
    bookmaker_key: close.source === 'pinnacle_closing' ? 'pinnacle' : null,
    devig_mode: closingDevigMode(closingLine),
  };

  // WORK-2026121563 rule 4: every market but moneyline is this pick's close only at the pick's
  // own line. Rule 5: no CLV is made in its place. Rule 6: the close and both lines are kept.
  if (teamFamily !== 'game_moneyline') {
    const lineComparison = { pickLine: readLine(pick.line), closingLine: readLine(pickSideClose.line) };
    const lineStatus = compareLines(lineComparison.pickLine, lineComparison.closingLine);
    if (lineStatus) {
      return {
        result: null,
        status: lineStatus,
        resolvedMarketKey: market.providerMarketKey,
        availableMarkets: [],
        closingSourceVerification: sourceVerification,
        close,
        resolvedClosingLine,
        lineComparison,
      };
    }
  }

  const result = computeClvFromClosingLine(pick, pickSideClose, resolvedSide, sourceVerification);
  if (!result) {
    return {
      result: null,
      status: 'missing_priced_side',
      resolvedMarketKey,
      availableMarkets: [],
      closingSourceVerification: sourceVerification,
    };
  }

  return {
    result,
    status: 'computed',
    resolvedMarketKey: market.providerMarketKey,
    availableMarkets: [],
    closingSourceVerification: sourceVerification,
    close,
    resolvedClosingLine,
    ...(teamFamily === 'game_moneyline'
      ? {}
      : { lineComparison: { pickLine: readLine(pick.line), closingLine: readLine(pickSideClose.line) } }),
  };
}

/** A line as a finite number, or null. Never read from the pick's text (WORK-2026121563 rule 4). */
function readLine(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    // The database returns numeric columns as strings; 8 and 8.0 are the same line.
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** The other team's line. `0 - x` rather than `-x`, so a pick'em stays 0 and not -0. */
function oppositeLine(line: number | null): number | null {
  return line === null ? null : 0 - line;
}

/** Null when the lines match, otherwise the status that says why there is no CLV. */
export function compareLines(
  pickLine: number | null,
  closingLine: number | null,
): 'closing_line_moved' | 'line_unknown' | null {
  if (pickLine === null || closingLine === null) return 'line_unknown';
  return pickLine === closingLine ? null : 'closing_line_moved';
}

/**
 * The only feed whose prices can be a close. Market keys here are SGO's names, and another feed
 * may save something else under the same one.
 */
const CLOSING_PRICE_FEED = 'sgo';

/** One market of one game, as history stores it. */
interface ClosingMarket {
  providerEventId: string;
  providerMarketKey: string;
  providerParticipantId: string | null;
  startsAt: string | null;
}

/**
 * SGO's last live price before the start, and whether it is fresh enough to be the close.
 * Pinnacle first, then any book. An old Pinnacle price does not block a fresh one.
 *
 * `findClosingLine` does not tell feeds apart. When it answers with an SGO row, that row is also
 * the last among SGO's own. When it answers with another feed's, that row may hide SGO's, so the
 * prices just before the start are read again and only SGO's are considered.
 */
async function findClose(
  repositories: { providerOffers: ProviderOfferRepository; closingPrices?: ClosingPriceRepository },
  market: ClosingMarket,
): Promise<{ line: ClosingLineLike; close: ClosingPriceEvidence } | null> {
  const { startsAt, ...keys } = market;
  if (!startsAt) {
    return null;
  }
  const criteria = { ...keys, before: startsAt };
  const isForeign = (offer: ProviderOfferRecord | null) => offer !== null && offer.provider_key !== CLOSING_PRICE_FEED;
  const pinnacle = await repositories.providerOffers.findClosingLine({ ...criteria, bookmakerKey: 'pinnacle' });
  let offer: ClosingOffer | null = pinnacle;
  let foreign = isForeign(pinnacle);
  if (!foreign && !(pinnacle && isTrustedCloseTime(pinnacle.snapshot_at, startsAt))) {
    const anyBook = await repositories.providerOffers.findClosingLine(criteria);
    offer = anyBook;
    foreign = isForeign(anyBook);
  }
  if (foreign) {
    offer = await findCloseAmongFeeds(repositories.closingPrices, market, startsAt);
  }
  const line = asClosingLineLike(offer);
  if (!offer || !line) {
    return null;
  }
  return {
    line,
    close: {
      trusted: isTrustedCloseTime(line.snapshot_at, startsAt),
      source: closingPriceLabel(offer) === 'pinnacle_closing' ? 'pinnacle_closing' : 'consensus_closing',
      snapshotAt: line.snapshot_at,
      startsAt,
      ageMs: closeAgeMs(line.snapshot_at, startsAt),
    },
  };
}

/**
 * The trusted close among SGO's own prices, or null. Reads the whole trusted window
 * page by page, so neither another feed's rows nor a busy game can hide the close.
 */
async function findCloseAmongFeeds(
  closingPrices: ClosingPriceRepository | undefined,
  market: ClosingMarket,
  startsAt: string,
): Promise<ClosingOffer | null> {
  if (!closingPrices) {
    return null;
  }
  const rows = await closingPrices.readHistoryWindow(
    market.providerEventId,
    new Date(Date.parse(startsAt) - MAX_TRUSTED_PRICE_AGE_MS).toISOString(),
    startsAt,
  );
  return chooseTrustedClose(
    rows.filter(
      (row) =>
        row.provider_key === CLOSING_PRICE_FEED &&
        row.provider_market_key === market.providerMarketKey &&
        (row.provider_participant_id ?? null) === market.providerParticipantId,
    ),
    startsAt,
  );
}

/** The market a pick is linked to by its market_universe row, or null. */
async function resolveLinkedMarket(
  pick: PickRecord,
  repositories: { events: EventRepository; marketUniverse?: IMarketUniverseRepository },
): Promise<ClosingMarket | null> {
  const metadata = asRecord(pick.metadata);
  const marketUniverseId = readString(metadata, 'marketUniverseId') ?? readString(metadata, 'universeId');
  if (!repositories.marketUniverse || !marketUniverseId) {
    return null;
  }

  const [row] = await repositories.marketUniverse.findByIds([marketUniverseId]);
  if (!row) {
    console.warn({ marketUniverseId }, 'market_universe_row_not_found for CLV computation');
    return null;
  }
  const event = await repositories.events.findByExternalId(row.provider_event_id);
  return {
    providerEventId: row.provider_event_id,
    providerMarketKey: row.provider_market_key,
    providerParticipantId: row.provider_participant_id ?? null,
    startsAt:
      (event ? readGameStart(event) : null) ?? parseStartTime(readRetainedEventStartTime(metadata)),
  };
}

/**
 * The CLV against one closing line, or null when the pick's own side has no price.
 *
 * WORK-2026121563 rules 1 and 2: the closing chance minus the pick's chance, on the pick's side,
 * both straight from the American prices with the margin in both. The other side's price never
 * changes it, so one-sided and two-sided closes use the same sum. Same price gives exactly 0;
 * a better price than the close is above 0 and beats it.
 */
function computeClvFromClosingLine(
  pick: PickRecord,
  closingLine: ClosingLineLike,
  resolvedSide: 'over' | 'under',
  sourceVerification: ClosingSourceVerification,
): CLVResult | null {
  const pricedSide = readClosingSideOdds(closingLine, resolvedSide);
  if (pricedSide === null) {
    return null;
  }

  // Unrounded chances, so only the difference is rounded: +120 against -112 is 0.0737564, not 0.073757.
  const pickImpliedProb = americanToImpliedProbability(pick.odds as number);
  const closingImpliedProb = americanToImpliedProbability(pricedSide);
  if (pickImpliedProb === null || closingImpliedProb === null) {
    return null;
  }
  const clvRaw = roundTo(closingImpliedProb - pickImpliedProb, 6);

  return {
    pickOdds: pick.odds as number,
    closingOdds: pricedSide,
    closingLine: closingLine.line,
    closingSnapshotAt: closingLine.snapshot_at,
    clvRaw,
    clvPercent: roundTo(clvRaw * 100, 4),
    beatsClosingLine: clvRaw > 0,
    providerKey: closingLine.provider_key,
    clvVersion: CLV_CALCULATION_VERSION,
    closingSourceVerification: sourceVerification,
  };
}

/** WORK-2026121563 rule 2: how the close was priced, read from the close itself. */
function closingDevigMode(closingLine: ClosingLineLike): ResolvedClosingLine['devig_mode'] {
  return isAmericanPrice(closingLine.over_odds) && isAmericanPrice(closingLine.under_odds)
    ? 'PAIRED'
    : 'FALLBACK_SINGLE_SIDED';
}

async function resolvePickEventContext(
  pick: PickRecord,
  repositories: {
    participants: ParticipantRepository;
    events: EventRepository;
    eventParticipants: EventParticipantRepository;
  },
): Promise<PickEventContext | null> {
  // Game totals are event-scoped and intentionally have no participant linkage.
  // Resolve their event directly from canonical pick metadata, then use the event's
  // external_id to join verified provider offer history / market_universe closing data.
  if (isEventScopedTotalPick(pick)) {
    return resolveEventScopedTotalContext(pick, repositories.events);
  }

  if (teamSidedFamily(pick)) {
    return resolveTeamSidedContext(pick, repositories);
  }

  // Resolve participant: use direct FK if set; otherwise fuzzy-match from metadata.player
  const resolvedParticipantId = await resolveParticipantId(pick, repositories.participants);
  if (!resolvedParticipantId) {
    return null;
  }

  const participant = await repositories.participants.findById(resolvedParticipantId);
  if (!participant) {
    return null;
  }

  const links = await repositories.eventParticipants.listByParticipant(resolvedParticipantId);
  if (links.length === 0) {
    return null;
  }

  const matchedEvent = chooseOwnEvent(
    pick,
    await repositories.events.listByIds(links.map((link) => link.event_id)),
  );
  if (!matchedEvent?.external_id) {
    return null;
  }

  const matchedLink = links.find((link) => link.event_id === matchedEvent.id);
  const participantSide = matchedLink?.role === 'home' || matchedLink?.role === 'away'
    ? matchedLink.role
    : null;

  return {
    providerEventId: matchedEvent.external_id,
    eventStartTime:
      readGameStart(matchedEvent) ??
      parseStartTime(readRetainedEventStartTime(asRecord(pick.metadata))),
    participantExternalId: participant.external_id,
    participantSide,
  };
}

/**
 * The game and side of a full-game moneyline or spread, for a settlement made by hand. Grading's
 * own rules choose the team and the game, so both kinds of settlement use the same close.
 */
async function resolveTeamSidedContext(
  pick: PickRecord,
  repositories: {
    participants: ParticipantRepository;
    events: EventRepository;
    eventParticipants: EventParticipantRepository;
  },
): Promise<PickEventContext | null> {
  const teamId = await resolvePickParticipantId(pick, repositories, 'team');
  if (!teamId) {
    return null;
  }
  const graded = await resolveGradingEvent(
    pick,
    teamId,
    classifyMarketFamilyForGrading(normalizePickMarketKey(pick.market)),
    repositories,
  );
  let event = graded.event;
  if (graded.reason === 'event_match_ambiguous') {
    // Two games that day: the pick's exact start time may still name one of them.
    const links = await repositories.eventParticipants.listByParticipant(teamId);
    event = chooseOwnEvent(
      pick,
      await repositories.events.listByIds(links.map((link) => link.event_id)),
    );
  }
  if (!event?.external_id) {
    return null;
  }
  return {
    providerEventId: event.external_id,
    eventStartTime:
      readGameStart(event) ?? parseStartTime(readRetainedEventStartTime(asRecord(pick.metadata))),
    participantExternalId: null,
    participantSide: await resolvePickTeamSide(pick, event.id, repositories),
  };
}

async function resolveEventScopedTotalContext(
  pick: PickRecord,
  events: EventRepository,
): Promise<PickEventContext | null> {
  const metadata = asRecord(pick.metadata);
  const providerEventId = readString(metadata, 'providerEventId');
  const eventName = readEventScopedTotalEventName(metadata);
  const retainedEventStartTime = readRetainedEventStartTime(metadata);

  // Ids before names: with the feed's game id, the name is never used to find the game.
  const ownEvent =
    providerEventId && metadata['eventIdSource'] === EVENT_ID_FROM_NAME
      ? null
      : await findOwnEvent(pick, providerEventId ? null : eventName, events);
  const ownContext = ownEvent
    ? eventScopedContextFromEvent(pick, ownEvent, retainedEventStartTime)
    : null;
  if (ownContext || !providerEventId) {
    return ownContext;
  }

  const event = await events.findByExternalId(providerEventId);
  if (event) {
    return comparePickDate(pick, event) === 'different'
      ? null
      : eventScopedContextFromEvent(pick, event, retainedEventStartTime);
  }
  return retainedEventStartTime
    ? {
        providerEventId,
        eventStartTime: parseStartTime(retainedEventStartTime),
        participantExternalId: null,
        participantSide: null,
      }
    : null;
}

function readRetainedEventStartTime(metadata: Record<string, unknown>): string | null {
  const eventStartTime =
    readString(metadata, 'eventStartTime') ?? readString(metadata, 'eventTime');
  return eventStartTime && Number.isFinite(Date.parse(eventStartTime))
    ? eventStartTime
    : null;
}

function readEventScopedTotalEventName(metadata: Record<string, unknown>): string | null {
  const eventName = readString(metadata, 'eventName');
  if (eventName) {
    return eventName;
  }

  // Historical game-total submissions predate explicit event linkage. Their
  // canonical thesis format begins "<away> vs. <home> totals over|under ...".
  // Extract only that exact matchup; arbitrary prose remains unresolved.
  const thesis = readString(metadata, 'thesis');
  const match = thesis?.match(/^(.+?\s+vs\.\s+.+?)\s+totals?\s+(?:over|under)\b/i);
  return match?.[1]?.trim() || null;
}

function eventScopedContextFromEvent(
  pick: PickRecord,
  event: {
    sport_id: string;
    external_id: string | null;
    event_date: string;
    metadata: Record<string, unknown>;
  },
  retainedEventStartTime: string | null = null,
): PickEventContext | null {
  if (
    !event.external_id ||
    (pick.sport_id && event.sport_id.toLowerCase() !== pick.sport_id.toLowerCase())
  ) {
    return null;
  }

  return {
    providerEventId: event.external_id,
    // The game's own start wins: the one saved with the pick misses a later correction.
    eventStartTime: readGameStart(event) ?? parseStartTime(retainedEventStartTime),
    participantExternalId: null,
    participantSide: null,
  };
}

/**
 * The pick's own game, or null when that isn't certain. Grading's rule, so a grade and
 * its closing price never use different games: the saved game id first, then the name and
 * date. An id that submission filled in from the name is matched again, and a game on
 * another day than the pick's is never used. Where grading finds two games that day and
 * refuses, the pick's exact start time may still name one of them.
 */
function chooseOwnEvent(pick: PickRecord, events: EventRow[]): EventRow | null {
  const metadata = asRecord(pick.metadata);
  const hasOwnId =
    readString(metadata, 'eventId') && metadata['eventIdSource'] !== EVENT_ID_FROM_NAME;
  const named = hasOwnId
    ? pick
    : ({ ...pick, metadata: { ...metadata, eventId: null } } as PickRecord);
  const startsAt = readRetainedEventStartTime(metadata);
  const choice = chooseEventForPick(named, events);
  const { event } =
    choice.reason === 'event_match_ambiguous' && startsAt
      ? chooseEventForPick(
          named,
          events.filter((candidate) =>
            Date.parse(readEventStartTime(candidate)) === Date.parse(startsAt)),
        )
      : choice;
  return event && comparePickDate(pick, event) !== 'different' ? event : null;
}

/** The game saved with the pick, or the only game of that name on the pick's date. */
async function findOwnEvent(
  pick: PickRecord,
  eventName: string | null,
  events: EventRepository,
): Promise<EventRow | null> {
  const metadata = asRecord(pick.metadata);
  const savedId = readString(metadata, 'eventId');
  const saved = savedId
    ? ((await events.findById(savedId)) ?? (await events.findByExternalId(savedId)))
    : null;
  if (saved && metadata['eventIdSource'] !== EVENT_ID_FROM_NAME) {
    return comparePickDate(pick, saved) === 'different' ? null : saved;
  }
  const name = eventName ?? saved?.event_name;
  const dates = pickDateBounds(pick);
  // A name alone never settles which game it is: `chooseEventForPick` refuses a pick with no date.
  if (!name || !dates) {
    return null;
  }
  return chooseOwnEvent(
    { ...pick, metadata: { ...metadata, eventId: null, eventName: name } } as PickRecord,
    (await events.listByName(name, { sportId: pick.sport_id, ...dates })).filter(
      (event) => !pick.sport_id || event.sport_id.toLowerCase() === pick.sport_id.toLowerCase(),
    ),
  );
}

/** The latest start on the game's record, or null. Never guessed from the date. */
function readGameStart(event: { metadata: unknown }): string | null {
  return parseStartTime(asRecord(event.metadata)['starts_at']);
}

/** For telling two games apart only. Never the cut-off for a closing price. */
function readEventStartTime(event: { event_date: string; metadata: Record<string, unknown> }) {
  const metadata = asRecord(event.metadata);
  const startsAt = metadata.starts_at;
  return typeof startsAt === 'string' && startsAt.trim().length > 0
    ? startsAt
    : `${event.event_date}T23:59:59Z`;
}

/**
 * How far before an event's start the market-mismatch diagnostic looks for
 * offers. Every sport's pre-game offers fall well inside it.
 */
const MARKET_MISMATCH_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000;

async function logMarketMismatchIfNeeded(
  pick: PickRecord,
  eventContext: PickEventContext,
  providerOffers: ProviderOfferRepository,
  logger: Pick<Console, 'warn'> | undefined,
): Promise<string[]> {
  // Bounded to this event and a window ending at its start. The snapshot_at <=
  // eventStartTime predicate is the same one applied below; the lower bound lets
  // Postgres prune daily partitions instead of planning against all of them.
  const { eventStartTime } = eventContext;
  const eventStartMs = Date.parse(eventStartTime ?? '');
  if (!Number.isFinite(eventStartMs)) {
    return [];
  }
  const offers = await providerOffers.listByProvider('sgo', {
    providerEventId: eventContext.providerEventId,
    snapshotAtOrAfter: new Date(
      eventStartMs - MARKET_MISMATCH_LOOKBACK_MS,
    ).toISOString(),
    snapshotAtOrBefore: new Date(eventStartMs).toISOString(),
  });
  const relatedOffers = offers.filter(
    (offer): offer is ClvComparableOffer =>
      isClvComparableOffer(offer) &&
      offer.provider_event_id === eventContext.providerEventId &&
      Date.parse(offer.snapshot_at) <= eventStartMs &&
      offer.provider_participant_id === eventContext.participantExternalId,
  );

  if (relatedOffers.length === 0) {
    return [];
  }

  const availableMarkets = [...new Set(relatedOffers.map((offer) => offer.provider_market_key))].sort();
  logger?.warn?.(
    `CLV market mismatch for pick ${pick.id}: pick.market="${pick.market}" available=${availableMarkets.join(', ')}`,
  );
  return availableMarkets;
}

function asClosingLineLike(offer: ClosingOffer | null): ClosingLineLike | null {
  if (
    !offer ||
    typeof offer.snapshot_at !== 'string' ||
    offer.snapshot_at.length === 0 ||
    typeof offer.provider_key !== 'string' ||
    offer.provider_key.length === 0
  ) {
    return null;
  }

  return {
    line: offer.line,
    over_odds: offer.over_odds ?? null,
    under_odds: offer.under_odds ?? null,
    snapshot_at: offer.snapshot_at,
    provider_key: offer.provider_key,
  };
}

function isClvComparableOffer(offer: ProviderOfferRecord): offer is ClvComparableOffer {
  return (
    typeof offer.provider_event_id === 'string' &&
    offer.provider_event_id.length > 0 &&
    typeof offer.provider_market_key === 'string' &&
    offer.provider_market_key.length > 0 &&
    typeof offer.snapshot_at === 'string' &&
    offer.snapshot_at.length > 0
  );
}

/**
 * Resolve participant_id for a pick.
 * Priority: pick.participant_id → fuzzy name match from metadata.player + metadata.sport.
 * Returns null if no unambiguous match is found (fail-open: CLV stays null).
 * Exported for the WORK-2026110802 test that pins its manual-player guard directly: through
 * computeCLVOutcome that guard is shadowed by the earlier exclusion.
 */
export async function resolveParticipantId(
  pick: PickRecord,
  participants: ParticipantRepository,
): Promise<string | null> {
  if (pick.participant_id) {
    return pick.participant_id;
  }

  // WORK-2026110802: never launder a manual, unverified player into a canonical
  // participant by name. computeCLVOutcome already refuses these picks; this keeps the
  // fallback itself closed for any future caller.
  if (isManualPlayerUnverifiedIdentityPick(pick)) {
    return null;
  }

  const metadata = asRecord(pick.metadata);
  const playerName = typeof metadata['player'] === 'string' ? metadata['player'].trim() : '';
  if (!playerName) {
    return null;
  }

  const sport = typeof metadata['sport'] === 'string' ? metadata['sport'].trim() : undefined;
  const candidates = await participants.listByType('player', sport);
  const matches = candidates.filter(
    (c) => normalizeName(c.display_name) === normalizeName(playerName),
  );

  // Require exactly one match to avoid ambiguity (same logic as grading service)
  return matches.length === 1 ? (matches[0]?.id ?? null) : null;
}

/**
 * True when the pick's player was entered by hand with an unverified identity: the
 * server-stamped `metadata.playerProvenance` (the current `manual-unverified-identity` OR the
 * legacy `manual-coverage-gap`, which stored rows keep), or a
 * `participantResolution.manualPlayer` of any reason. Any one marker is sufficient, so a pick
 * carrying only one of them still gets no CLV, no automatic grading and no name resolution.
 */
export function isManualPlayerUnverifiedIdentityPick(pick: Pick<PickRecord, 'metadata'>): boolean {
  const metadata = asRecord(pick.metadata);
  if (isManualPlayerProvenance(metadata['playerProvenance'])) {
    return true;
  }
  const resolution = asRecord(metadata['participantResolution']);
  const manualPlayer = resolution['manualPlayer'];
  return manualPlayer !== undefined && manualPlayer !== null;
}

function normalizeName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}

function inferSelectionSide(selection: string) {
  const normalized = selection.toLowerCase();
  if (/\bover\b/.test(normalized)) {
    return 'over' as const;
  }
  if (/\bunder\b/.test(normalized)) {
    return 'under' as const;
  }
  // Smart-form serializes picks as "Player Name O X.5" / "O X.5" with abbreviated O/U.
  // Match standalone O/U token followed by a digit (e.g. "Brunson O 28.5", "O 8").
  if (/\bO\s+\d/.test(selection) || /^O\s+\d/.test(selection)) {
    return 'over' as const;
  }
  if (/\bU\s+\d/.test(selection) || /^U\s+\d/.test(selection)) {
    return 'under' as const;
  }
  return null;
}

function readClosingSideOdds(
  offer: ClosingLineLike,
  selectionSide: 'over' | 'under',
) {
  const requested = selectionSide === 'over' ? offer.over_odds : offer.under_odds;
  return isAmericanPrice(requested) ? requested : null;
}

function asRecord(value: unknown) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function roundTo(value: number, decimals: number) {
  const multiplier = 10 ** decimals;
  return Math.round(value * multiplier) / multiplier;
}
