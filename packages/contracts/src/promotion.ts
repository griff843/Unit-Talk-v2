import { personalAlertsControl } from './personal-alerts.js';
import type { CanonicalPick } from './picks.js';

export const promotionTargets = [
  'best-bets',
  'trader-insights',
  'exclusive-insights',
] as const;
export type PromotionTarget = (typeof promotionTargets)[number];

/**
 * UTV2-1923: human-capper delivery targets.
 *
 * `promotionTargets` above are the *model/board* lane: a pick reaches one of
 * them by scoring qualified against a PromotionPolicy. An authorized human
 * capper's pick reaches members through none of that machinery -- there is no
 * model, no edge, no CLV and no automated grading in its path -- so it cannot
 * be expressed as a promotion target without inventing a scoring policy that
 * would never run.
 *
 * It is still a *governed* delivery destination: it participates in the target
 * registry, in worker target coverage, and in the DB-backed delivery kill
 * switch, exactly as the promotion targets do. Everything that can stop a
 * promotion target can stop this one.
 *
 * `DISCORD_CAPPER_CHANNEL_ID` is deliberately NOT this target: that is the
 * private capper home/onboarding channel, not a member-facing destination.
 */
export const humanDeliveryTargets = ['official-picks'] as const;
export type HumanDeliveryTarget = (typeof humanDeliveryTargets)[number];

/**
 * Every delivery destination the registry, the worker coverage report and the
 * kill switch govern. Derive membership from this list -- never from a
 * hardcoded literal comparison, which is how `discord:<channelId>` became a
 * delivery lane that neither control could see (UTV2-1923).
 */
export const governedDeliveryTargets = [
  ...promotionTargets,
  ...humanDeliveryTargets,
] as const;
export type GovernedDeliveryTarget = (typeof governedDeliveryTargets)[number];

export function isHumanDeliveryTarget(value: string): value is HumanDeliveryTarget {
  return (humanDeliveryTargets as readonly string[]).includes(value);
}

export function isGovernedDeliveryTarget(value: string): value is GovernedDeliveryTarget {
  return (governedDeliveryTargets as readonly string[]).includes(value);
}

/**
 * WORK-2026092901: the recap release control for human-capper picks.
 *
 * Recaps are not outbox deliveries -- the per-pick settlement recap and the
 * daily/weekly/monthly aggregate post by direct fetch -- so the worker's
 * kill-switch check never sees them. Before this control existed, recaps about
 * human-capper picks were gated only on the `official-picks` switch, which
 * made releasing one pick implicitly release every recap about every settled
 * human-capper pick. This key is a separate row in the same
 * `delivery_kill_switch` table, read through the same fail-closed `isKilled`:
 * a missing row holds recaps. It is NOT a delivery target -- nothing is ever
 * enqueued to it -- so it is deliberately kept out of `governedDeliveryTargets`.
 */
export const humanCapperRecapControl = 'human-capper-recaps' as const;
export type HumanCapperRecapControl = typeof humanCapperRecapControl;

/**
 * WORK-2026122995: stops every result and update the worker sends about a published pick.
 * Not a delivery target. Like any control, no row means stopped.
 */
export const pickUpdatesControl = 'pick-updates' as const;

/**
 * A line update, and a hedge, each also need a switch of their own, so they can be saved and read
 * without posting while other updates post. The database adds these when it saves the update.
 */
export const lineUpdatesControl = 'line-updates' as const;
export const hedgeUpdatesControl = 'hedge-updates' as const;

/** Every key the delivery kill switch accepts: the governed targets plus the controls. */
export const deliveryControlKeys = [
  ...governedDeliveryTargets,
  humanCapperRecapControl,
  pickUpdatesControl,
  personalAlertsControl,
  lineUpdatesControl,
  hedgeUpdatesControl,
] as const;
export type DeliveryControlKey = (typeof deliveryControlKeys)[number];

export function isDeliveryControlKey(value: unknown): value is DeliveryControlKey {
  return typeof value === 'string' && (deliveryControlKeys as readonly string[]).includes(value);
}

export const approvalStatuses = [
  'pending',
  'approved',
  'rejected',
  'voided',
  'expired',
] as const;
export type ApprovalStatus = (typeof approvalStatuses)[number];

export const promotionStatuses = [
  'not_eligible',
  'eligible',
  'qualified',
  'promoted',
  'suppressed',
  'expired',
] as const;
export type PromotionStatus = (typeof promotionStatuses)[number];

export const promotionOverrideActions = [
  'force_promote',
  'suppress',
  'suppress_from_best_bets',
] as const;
export type PromotionOverrideAction = (typeof promotionOverrideActions)[number];

/**
 * Identifies the source of the edge score component in a promotion decision.
 * - 'real-edge': model probability vs Pinnacle devigged line (authoritative)
 * - 'consensus-edge': model probability vs multi-book devigged consensus
 * - 'sgo-edge': model probability vs SGO devigged line
 * - 'single-book-edge': model probability vs one non-SGO book when stronger sources are absent
 * - 'confidence-delta': confidence minus implied probability from submitted odds (self-reported)
 * - 'explicit': edge provided directly in pick.metadata.promotionScores.edge
 */
export const edgeSources = [
  'real-edge',
  'consensus-edge',
  'sgo-edge',
  'single-book-edge',
  'confidence-delta',
  'explicit',
] as const;
export type EdgeSource = (typeof edgeSources)[number];
export type EdgeSourceQuality = 'market-backed' | 'explicit' | 'confidence-fallback';
/**
 * How the edge value was computed.
 * - 'market-devigged': model probability vs a devigged provider offer (authoritative)
 * - 'confidence-delta': confidence minus implied odds — no market data, self-reported only
 */
export type EdgeMethod = 'market-devigged' | 'confidence-delta';
/**
 * Which provider tier supplied the market data used for edge computation.
 * - 'none': no market data found; confidence-delta fallback was used (UTV2-985)
 */
export type ProviderCoverageState = 'pinnacle' | 'consensus' | 'sgo' | 'single-book' | 'none';
export type EdgeFallbackReason =
  | 'missing-explicit-edge-and-market-edge'
  | 'no-pinnacle-offer'
  | 'no-consensus-books'
  | 'no-sgo-offer'
  | 'no-any-offer'
  | 'not-applicable'
  /** UTV2-1379: distinguishable fallback reasons. Additive only — classify
   * only what the code can prove; fall back to 'no-any-offer' when the
   * specific cause cannot be established with certainty. */
  | 'no-confidence'
  | 'no-market-key'
  | 'no-participant-scope'
  | 'no-provider-offer'
  | 'computation-error'
  /**
   * UTV2-1898: scope reasons. A provider offer may only back a pick when it
   * matches that pick's sport, event, market, participant side AND falls inside
   * the provider freshness window. Each dimension that cannot be established
   * names itself here rather than being silently dropped from the query --
   * the omitted-argument-means-unfiltered behaviour these replace is what let
   * an unrelated stale MLB offer supply edge to an NFL pick.
   */
  | 'no-sport-scope'
  | 'no-event-scope'
  | 'no-fresh-offer'
  | 'offer-participant-unattributed';

export interface PromotionScoreWeights {
  edge: number;
  trust: number;
  readiness: number;
  uniqueness: number;
  boardFit: number;
}

export interface PromotionScoreInputs {
  edge: number;
  trust: number;
  readiness: number;
  uniqueness: number;
  boardFit: number;
  /** UTV2-1022: pre-computed risk quality score (0–100). When present, used directly
   * instead of recomputing, enabling deterministic replay of stored snapshots. */
  riskScore?: number | undefined;
  /** UTV2-1022: individual sub-scores that produced riskScore. */
  riskComponents?: {
    varianceScore: number;
    kellyScore: number;
    lineMovementScore: number;
    dispersionScore: number;
  } | undefined;
}

export interface PromotionBoardCaps {
  perSlate: number;
  perSport: number;
  perGame: number;
}

export interface PromotionBoardState {
  currentBoardCount: number;
  sameSportCount: number;
  sameGameCount: number;
  duplicateCount: number;
}

export interface PromotionOverrideState {
  forcePromote?: boolean | undefined;
  suppress?: boolean | undefined;
  reason?: string | undefined;
}

export interface PromotionPolicy {
  target: PromotionTarget;
  minimumScore: number;
  minimumEdge: number;
  minimumTrust: number;
  confidenceFloor?: number | undefined;
  boardCaps: PromotionBoardCaps;
  weights: PromotionScoreWeights;
  version: string;
}

export interface BoardPromotionEvaluationInput {
  target: PromotionTarget;
  pick: CanonicalPick;
  approvalStatus: ApprovalStatus;
  hasRequiredFields: boolean;
  isStale: boolean;
  withinPostingWindow: boolean;
  marketStillValid: boolean;
  riskBlocked: boolean;
  scoreInputs: PromotionScoreInputs;
  minimumScore: number;
  confidenceFloor?: number | undefined;
  boardCaps: PromotionBoardCaps;
  boardState: PromotionBoardState;
  override?: PromotionOverrideState | undefined;
  decidedAt?: string | undefined;
  decidedBy?: string | undefined;
  version?: string | undefined;
}

export interface PromotionScoreBreakdown {
  edge: number;
  trust: number;
  readiness: number;
  uniqueness: number;
  boardFit: number;
  total: number;
}

export interface PromotionExplanationPayload {
  target: PromotionTarget;
  reasons: string[];
  suppressionReasons: string[];
  weights: PromotionScoreWeights;
}

export interface BoardPromotionDecision {
  status: PromotionStatus;
  target?: PromotionTarget | undefined;
  qualified: boolean;
  score: number;
  breakdown: PromotionScoreBreakdown;
  explanation: PromotionExplanationPayload;
  version: string;
  decidedAt: string;
  decidedBy: string;
}

export const bestBetsScoreWeights: PromotionScoreWeights = {
  edge: 0.35,
  trust: 0.25,
  readiness: 0.2,
  uniqueness: 0.1,
  boardFit: 0.1,
};

export const bestBetsPromotionPolicy: PromotionPolicy = {
  target: 'best-bets',
  minimumScore: 70,
  minimumEdge: 0,
  minimumTrust: 0,
  confidenceFloor: 0.6,
  boardCaps: {
    perSlate: 15,
    perSport: 10,
    perGame: 2,
  },
  weights: bestBetsScoreWeights,
  version: 'best-bets-v2',
};

export const traderInsightsPromotionPolicy: PromotionPolicy = {
  target: 'trader-insights',
  minimumScore: 80,
  minimumEdge: 85,
  minimumTrust: 85,
  confidenceFloor: 0.6,
  boardCaps: {
    perSlate: 15,
    perSport: 10,
    perGame: 2,
  },
  weights: {
    edge: 0.40,
    trust: 0.30,
    readiness: 0.15,
    uniqueness: 0.10,
    boardFit: 0.05,
  },
  version: 'trader-insights-v2',
};

export const exclusiveInsightsPromotionPolicy: PromotionPolicy = {
  target: 'exclusive-insights',
  minimumScore: 90,
  minimumEdge: 90,
  minimumTrust: 88,
  confidenceFloor: 0.6,
  boardCaps: {
    perSlate: 15,
    perSport: 10,
    perGame: 2,
  },
  weights: {
    edge: 0.45,
    trust: 0.30,
    readiness: 0.10,
    uniqueness: 0.10,
    boardFit: 0.05,
  },
  version: 'exclusive-insights-v2',
};

/**
 * A named scoring profile is a set of promotion policies (one per target)
 * that can be selected at runtime via env var. Profiles allow weight
 * experimentation without code deploys.
 *
 * All three canonical targets must be present in every profile.
 * Missing targets would silently disable promotion for that lane.
 */
export interface ScoringProfile {
  /** Unique identifier written to pick_promotion_history.metadata.scoringProfile */
  name: string;
  description: string;
  /** Semantic version for auditability (e.g., '1.0.0', '1.1.0') */
  version: string;
  /** When this profile was last modified */
  lastModifiedAt: string;
  /** Why this profile exists or was changed */
  rationale: string;
  /** Reference to backtest evidence (e.g., 'out/backtest/weight_backtest_2026-04-01.json') */
  backtestRef?: string | undefined;
  policies: {
    'best-bets': PromotionPolicy;
    'trader-insights': PromotionPolicy;
    'exclusive-insights': PromotionPolicy;
  };
}

/**
 * Default profile -- current production weights.
 * This is the baseline; all experiments are deltas from this.
 */
export const defaultScoringProfile: ScoringProfile = {
  name: 'default',
  description: 'Production baseline weights and expanded board caps for live proving',
  version: '2.1.0',
  lastModifiedAt: '2026-04-03',
  rationale: 'Sprint D intelligence plus PM-ratified board cap expansion to perSport 10, perSlate 15, perGame 2 for proving-loop throughput.',
  policies: {
    'best-bets': bestBetsPromotionPolicy,
    'trader-insights': traderInsightsPromotionPolicy,
    'exclusive-insights': exclusiveInsightsPromotionPolicy,
  },
};

/**
 * Conservative profile -- higher edge weight, lower trust weight.
 * Use when you want to prioritize pure mathematical edge over capper trust signals.
 */
export const conservativeScoringProfile: ScoringProfile = {
  name: 'conservative',
  description: 'Edge-weighted variant: edge +5%, trust -5% across all targets',
  version: '1.0.0',
  lastModifiedAt: '2026-03-29',
  rationale: 'Experimental variant for edge-dominant strategy testing. Not validated by backtest.',
  policies: {
    'best-bets': {
      ...bestBetsPromotionPolicy,
      weights: { edge: 0.40, trust: 0.20, readiness: 0.20, uniqueness: 0.10, boardFit: 0.10 },
      version: 'best-bets-conservative-v1',
    },
    'trader-insights': {
      ...traderInsightsPromotionPolicy,
      weights: { edge: 0.45, trust: 0.25, readiness: 0.15, uniqueness: 0.10, boardFit: 0.05 },
      version: 'trader-insights-conservative-v1',
    },
    'exclusive-insights': {
      ...exclusiveInsightsPromotionPolicy,
      weights: { edge: 0.50, trust: 0.25, readiness: 0.10, uniqueness: 0.10, boardFit: 0.05 },
      version: 'exclusive-insights-conservative-v1',
    },
  },
};

export const scoringProfiles: Record<string, ScoringProfile> = {
  default: defaultScoringProfile,
  conservative: conservativeScoringProfile,
};

export function resolveScoringProfile(name: string | undefined): ScoringProfile {
  const key = name ?? 'default';
  const profile = scoringProfiles[key];
  if (!profile) {
    throw new Error(
      `Unknown scoring profile "${key}". Available: ${Object.keys(scoringProfiles).join(", ")}`,
    );
  }
  return profile;
}

/**
 * Complete snapshot of all inputs that determined a promotion decision.
 * Stored in pick_promotion_history.metadata at decision time.
 * Given this snapshot and the policy thresholds, the original decision can be
 * deterministically reproduced by replayPromotion() in @unit-talk/domain.
 */
export interface PromotionDecisionSnapshot {
  /** Persisted final band at decision time for downstream analytics. */
  band?: string | undefined;
  /** Scoring profile name used at decision time (from UTV2-136). */
  scoringProfile: string;
  /** Policy version used at decision time (e.g. 'best-bets-v2'). */
  policyVersion: string;

  /** Raw 0–100 score component inputs before weighting. */
  scoreInputs: {
    edge: number;
    trust: number;
    readiness: number;
    uniqueness: number;
    boardFit: number;
    /**
     * Source of the edge component at decision time.
     * Absent on snapshots written before UTV2-222/223.
     */
    edgeSource?: EdgeSource | undefined;
    /**
     * Coarse source bucket used to measure fallback coverage without parsing
     * every source label.
     */
    edgeSourceQuality?: EdgeSourceQuality | undefined;
    /**
     * Set when edgeSourceQuality is confidence-fallback. Kept intentionally
     * small so operators can group root causes by stable labels.
     */
    edgeFallbackReason?: EdgeFallbackReason | undefined;
    /**
     * How the edge was computed — 'market-devigged' (authoritative) or
     * 'confidence-delta' (self-reported, no market data). Added UTV2-985.
     */
    edgeMethod?: EdgeMethod | undefined;
    /**
     * Which provider tier supplied market data, or 'none' when confidence-delta
     * fallback was used. Enables coverage auditing without JSON parsing. UTV2-985.
     */
    providerCoverageState?: ProviderCoverageState | undefined;
    /**
     * Explicit reason when uniqueness returned the fallback value (no open-picks
     * data available). UTV2-987.
     */
    uniquenessFallbackReason?: string | undefined;
    /**
     * Dimensions used to compute uniqueness score when open-picks data was
     * available. Null when explicit uniqueness score was provided. UTV2-987.
     */
    uniquenessInputs?: {
      sameSportMarketCount: number;
      selectionOverlapCount: number;
    } | undefined;
    /**
     * Composite risk/volatility quality score (0–100, higher = lower risk).
     * Added by UTV2-1022 (UTV2-607 spec). Optional for backward compat with pre-v3 snapshots.
     */
    riskScore?: number | undefined;
    /**
     * Four sub-scores that compose the risk score.
     * Added by UTV2-1022 (UTV2-607 spec). Optional for backward compat.
     */
    riskComponents?: {
      varianceScore: number;
      kellyScore: number;
      lineMovementScore: number;
      dispersionScore: number;
    } | undefined;
    /**
     * Effective risk modifier applied to the final promotion score (0.85–1.0).
     * 1.0 means no modifier (pre-v3 replay). Added by UTV2-1022.
     */
    riskModifier?: number | undefined;
  };

  /** Gate boolean/value inputs at the moment of decision. */
  gateInputs: {
    approvalStatus: string;
    hasRequiredFields: boolean;
    isStale: boolean;
    withinPostingWindow: boolean;
    marketStillValid: boolean;
    riskBlocked: boolean;
    confidenceFloor: number | null;
    pickConfidence: number | null;
  };

  /** Board occupancy at decision time used for cap evaluation. */
  boardStateAtDecision: {
    currentBoardCount: number;
    sameSportCount: number;
    sameGameCount: number;
    duplicateCount: number;
  };

  /** Weights resolved from the active scoring profile at decision time. */
  weightsUsed: {
    edge: number;
    trust: number;
    readiness: number;
    uniqueness: number;
    boardFit: number;
  };

  /** Override state applied at decision time, if any. */
  override?: {
    forcePromote?: boolean;
    suppress?: boolean;
    reason?: string;
  };

  /**
   * UTV2-1954: the exact market and sport the score was computed from. The
   * market-family multipliers, the family score cap and the unsupported-sport
   * cap all depend on them, so a replay without them computes a different
   * score. Absent on snapshots written before UTV2-1954; replayRecordedPromotion()
   * reports those as not reproducible rather than re-deciding them.
   */
  scoringContext?: PromotionScoringContext | undefined;
}

/**
 * UTV2-1954: the scoring inputs that come from the pick itself rather than
 * from scoreInputs. `market` is the raw market string the scorer classified
 * ('' when the pick had none); `sport` is metadata.sport, or null.
 */
export interface PromotionScoringContext {
  market: string;
  sport: string | null;
}

/**
 * UTV2-1954: read a snapshot's scoring context, or null when it is absent or
 * malformed. Null means the market-adjusted score cannot be reproduced.
 */
export function readPromotionScoringContext(
  snapshot: Pick<PromotionDecisionSnapshot, 'scoringContext'>,
): PromotionScoringContext | null {
  const context: unknown = snapshot.scoringContext;
  if (!context || typeof context !== 'object' || Array.isArray(context)) {
    return null;
  }
  const record = context as Record<string, unknown>;
  const market = record['market'];
  const sport = record['sport'];
  if (typeof market !== 'string') {
    return null;
  }
  if (sport !== null && typeof sport !== 'string') {
    return null;
  }
  return { market, sport };
}

export interface TargetRegistryEntry {
  target: GovernedDeliveryTarget;
  enabled: boolean;
  disabledReason?: string;
  /** Percentage of picks delivered to this target (0-100). Default 100. */
  rolloutPct: number;
  /** Optional sport filter. When set, only picks with a matching sport are delivered. */
  sportFilter?: string[];
}

export const blockedDiscordTargets = [
  'discord:exclusive-insights',
  'discord:game-threads',
  'discord:strategy-room',
] as const;
export type BlockedDiscordTarget = (typeof blockedDiscordTargets)[number];

export const defaultTargetRegistry: TargetRegistryEntry[] = [
  { target: 'best-bets', enabled: true, rolloutPct: 100 },
  { target: 'trader-insights', enabled: true, rolloutPct: 100 },
  {
    target: 'exclusive-insights',
    enabled: false,
    disabledReason: 'Activation contract required before live delivery',
    rolloutPct: 100,
  },
];

/**
 * UTV2-1923: the human-capper delivery target, registered DISABLED.
 *
 * It is held separately from `defaultTargetRegistry` on purpose.
 * `defaultTargetRegistry` is the set the `20260714130000_bootstrap_delivery_kill_switch_posture`
 * migration seeded rows for, and the UTV2-1427 live proof asserts a
 * `system-bootstrap` row exists for each of its members. `official-picks` has
 * no seeded row and must not pretend to -- and it needs none, because
 * `DeliveryKillSwitchRepository.isKilled()` is contractually fail-closed for a
 * target it has no row for. A missing row IS the killed state.
 *
 * So this target starts dead twice over: `enabled: false` in the registry, and
 * `killed` at the live switch for want of a row. Both must be deliberately
 * released before anything reaches a member.
 */
export const humanDeliveryTargetRegistry: TargetRegistryEntry[] = [
  {
    target: 'official-picks',
    enabled: false,
    disabledReason: 'Human capper official picks delivery is not activated',
    rolloutPct: 100,
  },
];

/** Every governed destination, promotion and human, in registry form. */
export const governedTargetRegistry: TargetRegistryEntry[] = [
  ...defaultTargetRegistry,
  ...humanDeliveryTargetRegistry,
];

export interface WorkerTargetCoverageReport {
  configuredWorkerTargets: string[];
  enabledPromotionTargets: GovernedDeliveryTarget[];
  missingWorkerTargets: Array<{
    target: GovernedDeliveryTarget;
    requiredWorkerTarget: string;
  }>;
  blockedWorkerTargets: string[];
  rejectedTargetMismatchCount: number;
  ok: boolean;
}

export function isBlockedDiscordTarget(target: string): target is BlockedDiscordTarget {
  return (blockedDiscordTargets as readonly string[]).includes(target);
}

export function deliveryTargetForPromotionTarget(
  target: GovernedDeliveryTarget,
  appEnv?: string | undefined,
): string {
  return appEnv === 'local' ? 'discord:canary' : `discord:${target}`;
}

/** Alias that names what it actually covers now: every governed destination. */
export const deliveryTargetForGovernedTarget = deliveryTargetForPromotionTarget;

export function parsePromotionTargetFromDeliveryTarget(
  target: string,
): PromotionTarget | null {
  if (!target.startsWith('discord:')) {
    return null;
  }

  const candidate = target.slice('discord:'.length);
  return promotionTargets.includes(candidate as PromotionTarget)
    ? candidate as PromotionTarget
    : null;
}

/**
 * UTV2-1923: the single derivation of "is this delivery target governed?".
 *
 * `apps/worker/src/runner.ts` previously answered this with three hardcoded
 * string comparisons, so BOTH the registry check and the DB kill switch simply
 * did not run for any target outside that literal list. Every caller that
 * decides whether a control applies must route through this function.
 */
export function parseGovernedTargetFromDeliveryTarget(
  target: string,
): GovernedDeliveryTarget | null {
  if (!target.startsWith('discord:')) {
    return null;
  }

  const candidate = target.slice('discord:'.length);
  return isGovernedDeliveryTarget(candidate) ? candidate : null;
}

export function isPromotionTargetBlocked(target: GovernedDeliveryTarget): boolean {
  return isBlockedDiscordTarget(deliveryTargetForPromotionTarget(target, 'production'));
}

export function evaluateWorkerTargetCoverage(input: {
  registry: readonly TargetRegistryEntry[];
  workerTargets: readonly string[];
  appEnv?: string | undefined;
}): WorkerTargetCoverageReport {
  const configuredWorkerTargets = [...new Set(input.workerTargets.map((target) => target.trim()).filter(Boolean))];
  const configuredSet = new Set(configuredWorkerTargets);
  const blockedWorkerTargets = configuredWorkerTargets.filter(isBlockedDiscordTarget);
  const enabledPromotionTargets = input.registry
    .filter((entry) => entry.enabled && !isPromotionTargetBlocked(entry.target))
    .map((entry) => entry.target);
  const missingWorkerTargets = enabledPromotionTargets
    .map((target) => ({
      target,
      requiredWorkerTarget: deliveryTargetForPromotionTarget(target, input.appEnv),
    }))
    .filter((entry) => !configuredSet.has(entry.requiredWorkerTarget));
  const rejectedTargetMismatchCount = missingWorkerTargets.length + blockedWorkerTargets.length;

  return {
    configuredWorkerTargets,
    enabledPromotionTargets,
    missingWorkerTargets,
    blockedWorkerTargets,
    rejectedTargetMismatchCount,
    ok: rejectedTargetMismatchCount === 0,
  };
}

export function formatWorkerTargetCoverageError(report: WorkerTargetCoverageReport): string {
  const missing = report.missingWorkerTargets.map(
    (entry) => `${entry.target} requires ${entry.requiredWorkerTarget}`,
  );
  const blocked = report.blockedWorkerTargets.map((target) => `${target} is blocked`);
  return [...missing, ...blocked].join('; ');
}

/**
 * Rollout config override shape parsed from UNIT_TALK_ROLLOUT_CONFIG env var.
 * Example JSON: { "best-bets": { "rolloutPct": 50, "sportFilter": ["NBA","NFL"] } }
 */
export interface RolloutConfigOverride {
  rolloutPct?: number;
  sportFilter?: string[];
}

/**
 * Parse UNIT_TALK_ROLLOUT_CONFIG env var and return per-target overrides.
 * Returns an empty record when the env var is absent or unparseable.
 */
export function resolveRolloutConfig(
  env: { UNIT_TALK_ROLLOUT_CONFIG?: string | undefined } = process.env as Record<string, string | undefined>,
): Record<string, RolloutConfigOverride> {
  const raw = env.UNIT_TALK_ROLLOUT_CONFIG;
  if (!raw) return {};

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, RolloutConfigOverride> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const v = value as Record<string, unknown>;
      const override: RolloutConfigOverride = {};
      if (typeof v['rolloutPct'] === 'number') {
        override.rolloutPct = Math.max(0, Math.min(100, v['rolloutPct']));
      }
      if (Array.isArray(v['sportFilter'])) {
        override.sportFilter = (v['sportFilter'] as unknown[]).filter(
          (s): s is string => typeof s === 'string',
        );
      }
      result[key] = override;
    }
    return result;
  } catch {
    return {};
  }
}

export function resolveTargetRegistry(
  env: {
    UNIT_TALK_ENABLED_TARGETS?: string | undefined;
    UNIT_TALK_ROLLOUT_CONFIG?: string | undefined;
  } = process.env as Record<string, string | undefined>,
): TargetRegistryEntry[] {
  const raw = env.UNIT_TALK_ENABLED_TARGETS;
  let registry: TargetRegistryEntry[];

  if (!raw) {
    registry = governedTargetRegistry.map((entry) => ({ ...entry }));
  } else {
    const explicitlyEnabled = new Set(
      raw.split(',').map((t) => t.trim()).filter(Boolean),
    );

    // UTV2-1923: enumerate every governed destination, not only the promotion
    // ones. A target omitted from this map would carry no registry entry at
    // all, and `isTargetEnabled` answers `false` for an absent entry -- which
    // is fail-closed, but silently so, and unauditable.
    registry = governedDeliveryTargets.map((target) => ({
      target,
      enabled: explicitlyEnabled.has(target),
      rolloutPct: 100,
      ...(explicitlyEnabled.has(target)
        ? {}
        : {
            disabledReason: `Not listed in UNIT_TALK_ENABLED_TARGETS (${raw})`,
          }),
    }));
  }

  // Merge rollout config overrides
  const rolloutConfig = resolveRolloutConfig(env);
  for (const entry of registry) {
    if (isPromotionTargetBlocked(entry.target)) {
      entry.enabled = false;
      entry.disabledReason = 'Activation contract required before live delivery';
      continue;
    }

    const override = rolloutConfig[entry.target];
    if (!override) continue;
    if (override.rolloutPct !== undefined) {
      entry.rolloutPct = override.rolloutPct;
    }
    if (override.sportFilter !== undefined) {
      entry.sportFilter = override.sportFilter;
    }
  }

  return registry;
}

export function isTargetEnabled(
  target: string,
  registry: TargetRegistryEntry[],
): boolean {
  const entry = registry.find((e) => e.target === target);
  if (entry && isPromotionTargetBlocked(entry.target)) {
    return false;
  }
  return entry?.enabled ?? false;
}

/**
 * Deterministic FNV-1a 32-bit hash. Same input always produces same output.
 */
export function fnv1aHash(input: string): number {
  let hash = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193); // FNV prime
  }
  return hash >>> 0; // unsigned 32-bit
}

// ─── Exposure Gate ────────────────────────────────────────────────────────────

export interface ExposureGateConfig {
  /** Maximum open picks (validated/queued/posted) from the same submitter on the same event. */
  maxPicksPerGame: number;
  /** Maximum open picks from the same submitter today. */
  maxPicksPerDay: number;
  /** Whether the exposure gate is enabled. */
  enabled: boolean;
}

export const defaultExposureGateConfig: ExposureGateConfig = {
  maxPicksPerGame: 3,
  maxPicksPerDay: 15,
  enabled: true,
};

/**
 * Resolve exposure gate config from UNIT_TALK_EXPOSURE_GATE_CONFIG env var (JSON)
 * or return defaults. Malformed JSON silently falls back to defaults.
 */
export function resolveExposureGateConfig(
  env: { UNIT_TALK_EXPOSURE_GATE_CONFIG?: string } = process.env as Record<string, string | undefined>,
): ExposureGateConfig {
  const raw = env.UNIT_TALK_EXPOSURE_GATE_CONFIG;
  if (!raw) return { ...defaultExposureGateConfig };

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...defaultExposureGateConfig };
    }
    const obj = parsed as Record<string, unknown>;
    return {
      maxPicksPerGame:
        typeof obj['maxPicksPerGame'] === 'number' && Number.isFinite(obj['maxPicksPerGame'])
          ? obj['maxPicksPerGame']
          : defaultExposureGateConfig.maxPicksPerGame,
      maxPicksPerDay:
        typeof obj['maxPicksPerDay'] === 'number' && Number.isFinite(obj['maxPicksPerDay'])
          ? obj['maxPicksPerDay']
          : defaultExposureGateConfig.maxPicksPerDay,
      enabled:
        typeof obj['enabled'] === 'boolean'
          ? obj['enabled']
          : defaultExposureGateConfig.enabled,
    };
  } catch {
    return { ...defaultExposureGateConfig };
  }
}

export type ExposureGateRejectionReason = 'exposure-game-limit' | 'exposure-daily-limit';

export type RolloutSkipReason = 'rollout-pct' | 'sport-filter';

export interface RolloutCheckResult {
  allowed: boolean;
  skipReason?: RolloutSkipReason;
}

/**
 * Check whether a pick should be delivered to a target based on rollout controls.
 * @param pickId - The pick ID
 * @param target - The target name (e.g. 'best-bets')
 * @param pickSport - The sport from the pick metadata (may be null/undefined)
 * @param registry - The resolved target registry
 */
export function checkRolloutControls(
  pickId: string,
  target: string,
  pickSport: string | null | undefined,
  registry: TargetRegistryEntry[],
): RolloutCheckResult {
  const entry = registry.find((e) => e.target === target);
  if (!entry) return { allowed: true };

  // Sport filter check
  if (entry.sportFilter && entry.sportFilter.length > 0) {
    if (!pickSport || !entry.sportFilter.includes(pickSport)) {
      return { allowed: false, skipReason: 'sport-filter' };
    }
  }

  // Rollout percentage check
  if (entry.rolloutPct <= 0) {
    return { allowed: false, skipReason: 'rollout-pct' };
  }
  if (entry.rolloutPct >= 100) {
    return { allowed: true };
  }

  const bucket = fnv1aHash(`${pickId}:${target}`) % 100;
  if (bucket >= entry.rolloutPct) {
    return { allowed: false, skipReason: 'rollout-pct' };
  }

  return { allowed: true };
}

// ---------------------------------------------------------------------------
// UTV2-537: Typed accessor for promotion score components
// ---------------------------------------------------------------------------

/**
 * Convenience type for the 5 promotion score components.
 * These are the raw 0–100 inputs before weighting.
 */
export interface PromotionScoreComponents {
  edge: number;
  trust: number;
  readiness: number;
  uniqueness: number;
  boardFit: number;
  edgeSource?: EdgeSource | undefined;
  edgeSourceQuality?: EdgeSourceQuality | undefined;
  edgeFallbackReason?: EdgeFallbackReason | undefined;
}

/**
 * Parse a promotion history payload into a typed PromotionDecisionSnapshot.
 * Returns null if the payload is not a valid snapshot (e.g. pre-snapshot rows).
 */
export function parsePromotionSnapshot(
  payload: unknown,
): PromotionDecisionSnapshot | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }

  const record = payload as Record<string, unknown>;
  const scoreInputs = record['scoreInputs'];
  if (!scoreInputs || typeof scoreInputs !== 'object') {
    return null;
  }

  const si = scoreInputs as Record<string, unknown>;
  if (
    typeof si['edge'] !== 'number' ||
    typeof si['trust'] !== 'number' ||
    typeof si['readiness'] !== 'number' ||
    typeof si['uniqueness'] !== 'number' ||
    typeof si['boardFit'] !== 'number'
  ) {
    return null;
  }

  return payload as PromotionDecisionSnapshot;
}

/**
 * Extract just the score components from a promotion history payload.
 * Returns null if the payload doesn't contain valid score inputs.
 */
export function extractScoreComponents(
  payload: unknown,
): PromotionScoreComponents | null {
  const snapshot = parsePromotionSnapshot(payload);
  if (!snapshot) return null;
  return snapshot.scoreInputs;
}
