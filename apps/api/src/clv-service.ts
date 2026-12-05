import { isManualPlayerProvenance } from '@unit-talk/contracts';
import { americanToImplied, applyDevig } from '@unit-talk/domain';
import type {
  EventParticipantRepository,
  EventRepository,
  IMarketUniverseRepository,
  ParticipantRepository,
  PickRecord,
  ProviderOfferRecord,
  ProviderOfferRepository,
} from '@unit-talk/db';

// ── Closing-Source Hierarchy — INIT-4.3.1 ─────────────────────────────────────
// Version-controlled ranking of closing-source types. Lower rank = higher quality.
// isVerified=false means the source is a proxy, not an actual closing line.
// Rank 5 (opening_line_proxy) satisfies the fallback path but is NOT a verified source.

export const CLOSING_SOURCE_HIERARCHY_VERSION = '1' as const;

export type ClosingSourceType =
  | 'market_universe_provenance'  // rank 1: direct from pick's market universe record (ingestor-written)
  | 'pinnacle_closing'            // rank 2: Pinnacle closing line from provider_offers
  | 'consensus_closing'           // rank 3: any closing line from provider_offers (non-Pinnacle)
  | 'market_universe_fallback';   // rank 4: market universe via provider key lookup (alias fallback)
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
  /** Devig mode used in CLV computation. */
  devig_mode: string;
}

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
  /** True when only one side of the closing line was available — devig skipped, raw implied used. */
  isSingleSideDevig?: boolean;
  /** Verified closing-source provenance — always present on a computed result (INIT-4.3.1). */
  closingSourceVerification: ClosingSourceVerification;
}

export type CLVComputationStatus =
  | 'computed'
  | 'missing_pick_odds'
  | 'missing_selection_side'
  | 'missing_event_context'
  | 'missing_closing_line'
  | 'missing_priced_side'
  | 'devig_failed'
  // WORK-2026110802: the pick's player was entered by hand with an unverified identity (current
  // or legacy provenance). No reference data backs that player, so no closing line can be
  // attributed to it and CLV is never computed -- not even when the typed name happens to
  // equal a catalog name.
  | 'manual_player_unverified_identity';
  // 'opening_line_fallback' removed by INIT-4.3.2 — CLV quarantines on missing close

export interface CLVComputationOutcome {
  result: CLVResult | null;
  status: CLVComputationStatus;
  resolvedMarketKey: string | null;
  availableMarkets: string[];
  /** Set whenever a closing source was resolved, even if CLV computation failed after (INIT-4.3.1). */
  closingSourceVerification?: ClosingSourceVerification;
  /** Populated when status='computed'. Raw closing line data for pick_offer_snapshots write (UTV2-1262). */
  resolvedClosingLine?: ResolvedClosingLine;
}

/**
 * Pre-resolved event context for use in the graded-settlement path.
 * Passing this bypasses the internal event resolution in computeAndAttachCLV,
 * ensuring CLV uses the same event that grading resolved rather than re-resolving
 * by proximity (which can select a different, wrong event).
 */
export interface CLVPreResolvedContext {
  providerEventId: string;
  eventStartTime: string;
  participantExternalId: string | null;
  /** Optional: participant home/away role for moneyline CLV side selection. */
  participantSide?: 'home' | 'away' | null;
}

export interface ComputeAndAttachClvOptions {
  logger?: Pick<Console, 'warn'>;
  /** Skip internal event/participant resolution — use this context directly. */
  preResolvedContext?: CLVPreResolvedContext;
}

interface PickEventContext {
  providerEventId: string;
  eventStartTime: string;
  participantExternalId: string | null;
  /** home/away role for the resolved participant. Used for moneyline CLV side selection. */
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

// Market types where provider_offers rows are event-scoped (provider_participant_id = null).
// Mirrors the materializer's PARTICIPANT_FORBIDDEN_MARKET_TYPE_IDS check — CLV must use
// null participant when querying provider_offers for these markets, regardless of whether
// a participant is resolved from the pick.
const PARTICIPANT_FORBIDDEN_MARKET_TYPE_IDS = new Set([
  'game_total_ou',
  '1h_total_ou',
  '2h_total_ou',
]);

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

export async function computeCLVOutcome(
  pick: PickRecord,
  repositories: {
    providerOffers: ProviderOfferRepository;
    participants: ParticipantRepository;
    events: EventRepository;
    eventParticipants: EventParticipantRepository;
    marketUniverse?: IMarketUniverseRepository;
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

  const isMoneyline = pick.market === 'moneyline';

  // For O/U markets, infer side before event resolution (cheap check).
  // For moneyline, defer side inference until after event context so we can
  // use the participant's home/away role from event_participants.
  if (!isMoneyline) {
    const selectionSide = inferSelectionSide(pick.selection);
    if (!selectionSide) {
      return {
        result: null,
        status: 'missing_selection_side',
        resolvedMarketKey: null,
        availableMarkets: [],
      };
    }

    const directUniverseLine = await resolveClosingLineFromPickProvenance(
      pick,
      repositories.marketUniverse,
    );
    if (directUniverseLine) {
      const sourceVerification = makeClosingSourceVerification(
        directUniverseLine.sourceType,
        directUniverseLine.closingLine.provider_key,
      );
      const result = computeClvFromClosingLine(
        pick,
        directUniverseLine.closingLine,
        selectionSide,
        sourceVerification,
      );
      if (!result) {
        return {
          result: null,
          status: 'missing_priced_side',
          resolvedMarketKey: directUniverseLine.resolvedMarketKey,
          availableMarkets: [],
          closingSourceVerification: sourceVerification,
        };
      }

      return {
        result,
        status: 'computed',
        resolvedMarketKey: directUniverseLine.resolvedMarketKey,
        availableMarkets: [],
        closingSourceVerification: sourceVerification,
        resolvedClosingLine: {
          line: directUniverseLine.closingLine.line,
          over_odds: directUniverseLine.closingLine.over_odds,
          under_odds: directUniverseLine.closingLine.under_odds,
          snapshot_at: directUniverseLine.closingLine.snapshot_at,
          provider_key: directUniverseLine.closingLine.provider_key,
          provider_event_id: directUniverseLine.providerEventId,
          provider_market_key: directUniverseLine.resolvedMarketKey,
          provider_participant_id: directUniverseLine.providerParticipantId,
          bookmaker_key: null,
          devig_mode: 'proportional',
        },
      };
    }
  }

  const eventContext: PickEventContext | null = options.preResolvedContext
    ? { ...options.preResolvedContext, participantSide: options.preResolvedContext.participantSide ?? null }
    : await resolvePickEventContext(pick, repositories);
  if (!eventContext) {
    return {
      result: null,
      status: 'missing_event_context',
      resolvedMarketKey: null,
      availableMarkets: [],
    };
  }

  // Translate canonical market_type_id (e.g. 'player_turnovers_ou') to the SGO
  // provider market key (e.g. 'turnovers-all-game-ou') via the alias table.
  // Falls back through pick.market for historical rows already submitted with
  // provider-native market keys or legacy display strings.
  const canonicalMarketKey = pick.market_type_id ?? pick.market;
  const resolvedMarketKey =
    (await repositories.providerOffers.resolveProviderMarketKey(canonicalMarketKey, 'sgo')) ??
    (canonicalMarketKey === pick.market
      ? null
      : await repositories.providerOffers.resolveProviderMarketKey(pick.market, 'sgo')) ??
    pick.market;

  // game_total_ou / 1h_total_ou / 2h_total_ou offers are event-scoped in provider_offers
  // (provider_participant_id = null), so never pass a participant ID for these markets —
  // the participant_id from a team-linked pick would produce zero rows from the offer lookup.
  const isParticipantForbiddenMarket = PARTICIPANT_FORBIDDEN_MARKET_TYPE_IDS.has(canonicalMarketKey);

  const baseLineCriteria = {
    providerEventId: eventContext.providerEventId,
    providerMarketKey: resolvedMarketKey,
    // Moneyline and event-level total markets are event-scoped — use null participant.
    // Player-prop O/U markets are participant-scoped.
    providerParticipantId: (isMoneyline || isParticipantForbiddenMarket) ? null : eventContext.participantExternalId,
    before: eventContext.eventStartTime,
  };

  // Prefer Pinnacle closing line for highest-quality CLV; fall back to consensus
  let closingLine: ClosingLineLike | null = asClosingLineLike(
    await repositories.providerOffers.findClosingLine({
      ...baseLineCriteria,
      bookmakerKey: 'pinnacle',
    }),
  );
  let resolvedSourceType: ClosingSourceType | null = closingLine ? 'pinnacle_closing' : null;
  let usedBookmakerKey: string | null = closingLine ? 'pinnacle' : null;

  if (!closingLine) {
    closingLine = asClosingLineLike(
      await repositories.providerOffers.findClosingLine(baseLineCriteria),
    );
    if (closingLine) { resolvedSourceType = 'consensus_closing'; usedBookmakerKey = null; }
  }

  // Opening-line proxy path removed by INIT-4.3.2. CLV quarantines when no verified close exists.

  // Fallback: read closing data from market_universe (materializer snapshot).
  // market_universe stores the closing line written by the ingestor even when
  // provider_offers has no closing snapshot (alias mismatch, delayed ingest, etc.).
  if (!closingLine && repositories.marketUniverse) {
    const muRow = await repositories.marketUniverse.findClosingLineByProviderKey({
      providerEventId: baseLineCriteria.providerEventId,
      providerMarketKey: baseLineCriteria.providerMarketKey,
      providerParticipantId: baseLineCriteria.providerParticipantId,
    });
    if (muRow) {
      closingLine = {
        line: muRow.closing_line,
        over_odds: muRow.closing_over_odds,
        under_odds: muRow.closing_under_odds,
        snapshot_at: muRow.last_offer_snapshot_at,
        provider_key: muRow.provider_key,
      };
      resolvedSourceType = 'market_universe_fallback';
    }
  }

  if (!closingLine || !resolvedSourceType) {
    const availableMarkets = await logMarketMismatchIfNeeded(
      pick,
      eventContext,
      repositories.providerOffers,
      options.logger,
    );
    return {
      result: null,
      status: 'missing_closing_line',
      resolvedMarketKey,
      availableMarkets,
    };
  }

  const sourceVerification = makeClosingSourceVerification(resolvedSourceType, closingLine.provider_key);

  // Resolve final selection side for odds column mapping:
  // - O/U picks: 'over' or 'under' from selection string (already validated above)
  // - Moneyline: 'home' role → 'over' column, 'away' role → 'under' column
  let resolvedSide: 'over' | 'under';
  if (isMoneyline) {
    const participantSide = eventContext.participantSide;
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

  const pricedSide = readClosingSideOdds(closingLine, resolvedSide);
  if (!pricedSide) {
    return {
      result: null,
      status: 'missing_priced_side',
      resolvedMarketKey,
      availableMarkets: [],
      closingSourceVerification: sourceVerification,
    };
  }

  const pickImpliedProb = americanToImplied(pick.odds as number);
  const overImplied = americanToImplied(closingLine.over_odds as number);
  const underImplied = americanToImplied(closingLine.under_odds as number);
  const bothSidesAvailable = Number.isFinite(overImplied) && Number.isFinite(underImplied);
  const devigged = bothSidesAvailable
    ? applyDevig(overImplied, underImplied, 'proportional')
    : null;

  let closingImpliedProb: number;
  let isSingleSideDevig = false;

  if (devigged) {
    closingImpliedProb = resolvedSide === 'over' ? devigged.overFair : devigged.underFair;
  } else {
    // Only one closing side available — skip devig and use raw implied probability.
    // This occurs when the ingestor captured only one side of the moneyline market.
    const rawImplied = resolvedSide === 'over' ? overImplied : underImplied;
    if (!Number.isFinite(rawImplied)) {
      return {
        result: null,
        status: 'devig_failed',
        resolvedMarketKey,
        availableMarkets: [],
        closingSourceVerification: sourceVerification,
      };
    }
    closingImpliedProb = rawImplied;
    isSingleSideDevig = true;
  }

  const clvRaw = roundTo(pickImpliedProb - closingImpliedProb, 6);

  const result: CLVResult = {
    pickOdds: pick.odds as number,
    closingOdds: pricedSide,
    closingLine: closingLine.line,
    closingSnapshotAt: closingLine.snapshot_at,
    clvRaw,
    clvPercent: roundTo(clvRaw * 100, 4),
    beatsClosingLine: clvRaw > 0,
    providerKey: closingLine.provider_key,
    closingSourceVerification: sourceVerification,
    ...(isSingleSideDevig ? { isSingleSideDevig: true } : {}),
  };

  return {
    result,
    status: 'computed',
    resolvedMarketKey,
    availableMarkets: [],
    closingSourceVerification: sourceVerification,
    resolvedClosingLine: {
      line: closingLine.line,
      over_odds: closingLine.over_odds,
      under_odds: closingLine.under_odds,
      snapshot_at: closingLine.snapshot_at,
      provider_key: closingLine.provider_key,
      provider_event_id: baseLineCriteria.providerEventId,
      provider_market_key: baseLineCriteria.providerMarketKey,
      provider_participant_id: baseLineCriteria.providerParticipantId ?? null,
      bookmaker_key: usedBookmakerKey,
      devig_mode: 'proportional',
    },
  };
}

async function resolveClosingLineFromPickProvenance(
  pick: PickRecord,
  marketUniverse: IMarketUniverseRepository | undefined,
): Promise<{
  closingLine: ClosingLineLike;
  resolvedMarketKey: string;
  sourceType: 'market_universe_provenance';
  providerEventId: string;
  providerParticipantId: string | null;
} | null> {
  if (!marketUniverse) {
    return null;
  }

  const metadata = asRecord(pick.metadata);
  const marketUniverseId = readString(metadata, 'marketUniverseId') ?? readString(metadata, 'universeId');
  if (!marketUniverseId) {
    return null;
  }

  const [row] = await marketUniverse.findByIds([marketUniverseId]);
  if (!row) {
    console.warn({ marketUniverseId }, 'market_universe_row_not_found for CLV computation');
    return null;
  }
  if (row.closing_line === null) {
    return null;
  }

  return {
    closingLine: {
      line: row.closing_line,
      over_odds: row.closing_over_odds,
      under_odds: row.closing_under_odds,
      snapshot_at: row.last_offer_snapshot_at,
      provider_key: row.provider_key,
    },
    resolvedMarketKey: row.provider_market_key,
    sourceType: 'market_universe_provenance',
    providerEventId: row.provider_event_id,
    providerParticipantId: row.provider_participant_id ?? null,
  };
}

function computeClvFromClosingLine(
  pick: PickRecord,
  closingLine: ClosingLineLike,
  resolvedSide: 'over' | 'under',
  sourceVerification: ClosingSourceVerification,
): CLVResult | null {
  const pricedSide = readClosingSideOdds(closingLine, resolvedSide);
  if (!pricedSide) {
    return null;
  }

  const pickImpliedProb = americanToImplied(pick.odds as number);
  const overImplied = americanToImplied(closingLine.over_odds as number);
  const underImplied = americanToImplied(closingLine.under_odds as number);
  const bothSidesAvailable = Number.isFinite(overImplied) && Number.isFinite(underImplied);
  const devigged = bothSidesAvailable
    ? applyDevig(overImplied, underImplied, 'proportional')
    : null;

  let closingImpliedProb: number;
  let isSingleSideDevig = false;

  if (devigged) {
    closingImpliedProb = resolvedSide === 'over' ? devigged.overFair : devigged.underFair;
  } else {
    const rawImplied = resolvedSide === 'over' ? overImplied : underImplied;
    if (!Number.isFinite(rawImplied)) {
      return null;
    }
    closingImpliedProb = rawImplied;
    isSingleSideDevig = true;
  }

  const clvRaw = roundTo(pickImpliedProb - closingImpliedProb, 6);

  return {
    pickOdds: pick.odds as number,
    closingOdds: pricedSide,
    closingLine: closingLine.line,
    closingSnapshotAt: closingLine.snapshot_at,
    clvRaw,
    clvPercent: roundTo(clvRaw * 100, 4),
    beatsClosingLine: clvRaw > 0,
    providerKey: closingLine.provider_key,
    closingSourceVerification: sourceVerification,
    ...(isSingleSideDevig ? { isSingleSideDevig: true } : {}),
  };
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

  // Team moneyline picks carry metadata.teamId + metadata.eventId instead of
  // participant_id or metadata.player. Resolve via event ID directly, bypassing
  // the participant chain which only handles player names.
  if (pick.market === 'moneyline') {
    const metadata = asRecord(pick.metadata);
    const metaEventId = typeof metadata['eventId'] === 'string' ? metadata['eventId'] : null;
    if (metaEventId) {
      const event = await repositories.events.findById(metaEventId);
      if (event?.external_id) {
        const teamId = typeof metadata['teamId'] === 'string' ? metadata['teamId'] : null;
        const links = teamId
          ? await repositories.eventParticipants.listByParticipant(teamId)
          : [];
        const link = links.find((l) => l.event_id === event.id);
        const participantSide =
          link?.role === 'home' || link?.role === 'away' ? link.role : null;
        return {
          providerEventId: event.external_id,
          eventStartTime: readEventStartTime(event),
          participantExternalId: null,
          participantSide,
        };
      }
    }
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

  const candidateEvents = (
    await Promise.all(links.map((link) => repositories.events.findById(link.event_id)))
  )
    .filter((event): event is NonNullable<typeof event> => event !== null)
    .filter((event) => typeof event.external_id === 'string' && event.external_id.length > 0);

  if (candidateEvents.length === 0) {
    return null;
  }

  const matchedEvent = chooseEventForPick(pick, candidateEvents);
  if (!matchedEvent?.external_id) {
    return null;
  }

  const matchedLink = links.find((link) => link.event_id === matchedEvent.id);
  const participantSide = matchedLink?.role === 'home' || matchedLink?.role === 'away'
    ? matchedLink.role
    : null;

  return {
    providerEventId: matchedEvent.external_id,
    eventStartTime: readEventStartTime(matchedEvent),
    participantExternalId: participant.external_id,
    participantSide,
  };
}

async function resolveEventScopedTotalContext(
  pick: PickRecord,
  events: EventRepository,
): Promise<PickEventContext | null> {
  const metadata = asRecord(pick.metadata);
  const metadataEventId = readString(metadata, 'eventId');
  const providerEventId = readString(metadata, 'providerEventId');
  const eventName = readEventScopedTotalEventName(metadata);
  const retainedEventStartTime = readRetainedEventStartTime(metadata);

  if (metadataEventId) {
    const event =
      (await events.findById(metadataEventId)) ??
      (await events.findByExternalId(metadataEventId));
    const context = event
      ? eventScopedContextFromEvent(pick, event, retainedEventStartTime)
      : null;
    if (context) {
      return context;
    }
  }

  if (providerEventId) {
    if (retainedEventStartTime) {
      return {
        providerEventId,
        eventStartTime: retainedEventStartTime,
        participantExternalId: null,
        participantSide: null,
      };
    }

    const event = await events.findByExternalId(providerEventId);
    const context = event ? eventScopedContextFromEvent(pick, event) : null;
    if (context) {
      return context;
    }
  }

  if (!eventName) {
    return null;
  }

  let namedEvents = (await events.listByName(eventName)).filter(
    (event) =>
      Boolean(event.external_id) &&
      (!pick.sport_id || event.sport_id.toLowerCase() === pick.sport_id.toLowerCase()),
  );

  if (retainedEventStartTime) {
    const expectedStartTimeMs = Date.parse(retainedEventStartTime);
    namedEvents = namedEvents.filter(
      (event) => Date.parse(readEventStartTime(event)) === expectedStartTimeMs,
    );
  } else if (namedEvents.length > 1) {
    const pickCreatedAtMs = Date.parse(pick.created_at);
    if (!Number.isFinite(pickCreatedAtMs)) {
      return null;
    }

    const rankedEvents = namedEvents
      .map((event) => ({
        event,
        distanceMs: Math.abs(Date.parse(readEventStartTime(event)) - pickCreatedAtMs),
      }))
      .filter(({ distanceMs }) => Number.isFinite(distanceMs))
      .sort((left, right) => left.distanceMs - right.distanceMs);
    const nearest = rankedEvents[0];
    const runnerUp = rankedEvents[1];
    const maximumLinkDistanceMs = 36 * 60 * 60 * 1000;
    if (
      !nearest ||
      nearest.distanceMs > maximumLinkDistanceMs ||
      (runnerUp && runnerUp.distanceMs === nearest.distanceMs)
    ) {
      return null;
    }
    namedEvents = [nearest.event];
  }

  return namedEvents.length === 1
    ? eventScopedContextFromEvent(pick, namedEvents[0]!, retainedEventStartTime)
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
    eventStartTime: retainedEventStartTime ?? readEventStartTime(event),
    participantExternalId: null,
    participantSide: null,
  };
}

function chooseEventForPick(
  pick: PickRecord,
  events: Array<{
    id: string;
    event_name: string;
    event_date: string;
    external_id: string | null;
    metadata: Record<string, unknown>;
  }>,
) {
  const metadata = asRecord(pick.metadata);
  const eventName = typeof metadata.eventName === 'string' ? metadata.eventName.trim() : null;
  if (eventName) {
    const namedMatch = events.find(
      (event) => event.event_name.trim().toLowerCase() === eventName.toLowerCase(),
    );
    if (namedMatch) {
      return namedMatch;
    }
  }

  const pickCreatedAt = new Date(pick.created_at).getTime();
  return [...events].sort((left, right) => {
    const leftDistance = Math.abs(new Date(readEventStartTime(left)).getTime() - pickCreatedAt);
    const rightDistance = Math.abs(
      new Date(readEventStartTime(right)).getTime() - pickCreatedAt,
    );
    return leftDistance - rightDistance;
  })[0] ?? null;
}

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
  const eventStartMs = Date.parse(eventContext.eventStartTime);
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
      offer.snapshot_at <= eventContext.eventStartTime &&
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

function asClosingLineLike(offer: ProviderOfferRecord | null): ClosingLineLike | null {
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
    over_odds: offer.over_odds,
    under_odds: offer.under_odds,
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
  if (!Number.isFinite(requested)) return null;
  return requested as number;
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
