import { GAME_PERIODS, periodResultKey, type GamePeriod } from '@unit-talk/domain';
import type {
  GradeResultInsertInput,
  GradeResultRecord,
  IngestorRepositoryBundle,
} from '@unit-talk/db';
import { mapSGOStatus, hasNewTeamEvidence, readOnePersonSideIds } from './entity-resolver.js';
import { isOnePersonSideSport } from './sgo-leagues.js';
import type { SGOResolvedEvent } from './sgo-fetcher.js';
import type { SGOEventResult } from './results-fetcher.js';
import type { FinishedGameMemory } from './finished-game-memory.js';

// SGO_MARKET_KEY_TO_STAT_FIELDS removed (UTV2-448).
// The stat-field accumulation approach was deprecated - SGO support confirmed
// that odds.<oddID>.score is the correct field for grading all market types.
// Grading uses scoredMarket.score directly in resolveAndInsertResults below.

/**
 * The normalized SGO market key a game moneyline arrives under.
 *
 * UTV2-1889: this is not a guess. `parseSgoOddId` builds
 * `normalizedMarketKey` as `${statId}-all-${periodId}-${betTypeId}`
 * (`sgo-request-contract.ts`), with the entity segment hardcoded to `all`
 * regardless of whether the raw oddID said `home`, `away` or a player id. So
 * `points-home-game-ml-home` and `points-away-game-ml-away` both normalize to
 * `points-all-game-ml`, and the side survives only on `SGOMarketScore.providerSide`.
 * Production agrees: 280 `points-all-game-ml` rows exist and zero `game_ml_*` rows do.
 */
export const SGO_MONEYLINE_BASE_MARKET_KEY = 'points-all-game-ml';

/**
 * The canonical market key a moneyline *result* is stored under.
 *
 * This is deliberately a different key from {@link SGO_MONEYLINE_BASE_MARKET_KEY}
 * because it carries different data: `points-all-game-ml` rows hold a raw team
 * score, and `game_moneyline_win` rows hold an outcome in `{1, 0, 0.5}`. The
 * grading service refuses to read a moneyline from any other key for exactly that
 * reason, so the two key spaces must never be merged.
 *
 * The literal is duplicated from `MONEYLINE_RESULT_MARKET_KEY` in
 * `apps/api/src/grading-service.ts` because an app may not import another app
 * (core invariant 8). The duplication is *enforced* rather than documented:
 * `scripts/ops/track-only/sgo-journey-proof.ts` imports both and asserts they are
 * equal, so a change to either copy alone fails the suite.
 */
export const SGO_MONEYLINE_RESULT_MARKET_KEY = 'game_moneyline_win';

/** The normalized SGO market key carrying each team's raw full-game score. */
export const SGO_SPREAD_BASE_MARKET_KEY = 'points-all-game-sp';

/**
 * The canonical key a team's signed full-game margin is stored under. Duplicates
 * `SPREAD_RESULT_MARKET_KEY` in `apps/api/src/grading-service.ts`, because an app may
 * not import another app (core invariant 8). Raw scores keep their own key.
 */
export const SGO_SPREAD_RESULT_MARKET_KEY = 'game_spread_margin';

/**
 * Stored with a value of 1 for a player the feed shows sat out the whole game. Grading
 * voids the player's bets. Duplicates `PLAYER_DID_NOT_PLAY_RESULT_KEY` in
 * `apps/api/src/grading-service.ts` (core invariant 8).
 */
export const PLAYER_DID_NOT_PLAY_RESULT_KEY = 'player_did_not_play';

/** `system_runs.run_type` of the record written when a stored score later changes. */
export const RESULT_SCORE_CHANGED_RUN_TYPE = 'results.score_changed';

const SCORE_CHANGE_LOOKBACK_ROWS = 1000;

/**
 * How long a value the feed has already reported waits before it is recorded again, counted
 * from the last record of that result (WORK-2026122613). A feed that keeps switching between
 * two values then adds one record an hour, not one a poll. It is only delayed: a later poll
 * still finds the difference. A value never seen before is recorded at once.
 */
export const REPEATED_VALUE_WAIT_MS = 60 * 60 * 1000;

export type FullGameTeamScores =
  | { status: 'ok'; home: number; away: number }
  /** A side has no score. */
  | { status: 'missing' }
  /** The feed contradicts itself about a score. */
  | { status: 'conflict' };

/**
 * Both teams' full-game scores, from every full-game market that states one.
 *
 * WORK-2026121512: the spread, the moneyline and the team totals each carry both teams' scores,
 * and the game total carries their sum. If any two disagree, none is trusted. Period scores are
 * never read: a finalized game has been seen with a regulation score that could not be
 * reconciled with its full-game score.
 */
export function resolveFullGameTeamScores(
  scoredMarkets: SGOEventResult['scoredMarkets'],
): FullGameTeamScores {
  return resolveTeamScores(scoredMarkets, ['game']);
}

interface ReportedScores {
  home: ReadonlySet<number>;
  away: ReadonlySet<number>;
  /** Both teams together. */
  totals: ReadonlySet<number>;
}

/** Every score the feed gives for one part of a game. SGO may name that part more than one way. */
function readReportedScores(
  scoredMarkets: SGOEventResult['scoredMarkets'],
  sgoPeriods: readonly string[],
): ReportedScores {
  const keysFor = (bet: string) => new Set(sgoPeriods.map((period) => `points-all-${period}-${bet}`));
  const spreads = keysFor('sp');
  const moneylines = keysFor('ml');
  const overUnders = keysFor('ou');
  const scores: Record<'home' | 'away', Set<number>> = {
    home: new Set(),
    away: new Set(),
  };
  const totals = new Set<number>();
  for (const market of scoredMarkets) {
    if (
      market.providerParticipantId !== null ||
      !Number.isFinite(market.score)
    ) {
      continue;
    }
    if (
      (spreads.has(market.baseMarketKey) ||
        moneylines.has(market.baseMarketKey) ||
        // A team total is that team's score, and settles bets too.
        overUnders.has(market.baseMarketKey)) &&
      (market.providerSide === 'home' || market.providerSide === 'away')
    ) {
      scores[market.providerSide].add(market.score);
    } else if (
      overUnders.has(market.baseMarketKey) &&
      market.providerSide === null
    ) {
      totals.add(market.score);
    }
  }
  return { ...scores, totals };
}

function resolveTeamScores(
  scoredMarkets: SGOEventResult['scoredMarkets'],
  sgoPeriods: readonly string[],
): FullGameTeamScores {
  const { totals, ...scores } = readReportedScores(scoredMarkets, sgoPeriods);
  if (scores.home.size > 1 || scores.away.size > 1) {
    return { status: 'conflict' };
  }
  const [home] = scores.home;
  const [away] = scores.away;
  if (home === undefined || away === undefined) {
    return { status: 'missing' };
  }
  if ([...totals].some((total) => total !== home + away)) {
    return { status: 'conflict' };
  }
  return { status: 'ok', home, away };
}

/** Each pair of team scores the feed's own numbers allow. More than one when it contradicts itself. */
function possibleScores({ home, away }: ReportedScores): { home: number; away: number }[] {
  return [...home].flatMap((ours) => [...away].map((theirs) => ({ home: ours, away: theirs })));
}

/** SGO's names for each part. In baseball the first half is the first five innings. */
function sgoPeriodsFor(period: GamePeriod, sportId: string | null): readonly string[] {
  if (period === 'f5' || (period === '1h' && sportId === 'MLB')) return ['1ix5', '1h'];
  return [{ f3: '1ix3', f7: '1ix7' }[period as string] ?? period];
}

/** The score before any overtime, as the feed states it and as its two halves add up. */
function readRegulationScores(
  eventResult: Pick<SGOEventResult, 'scoredMarkets' | 'regulationScore'>,
  sportId: string | null,
): { home: number; away: number }[] {
  const [first, second] = (['1h', '2h'] as const).map((half) =>
    resolveTeamScores(eventResult.scoredMarkets, sgoPeriodsFor(half, sportId)),
  );
  return [
    ...(eventResult.regulationScore ? [eventResult.regulationScore] : []),
    ...(first?.status === 'ok' && second?.status === 'ok'
      ? [{ home: first.home + second.home, away: first.away + second.away }]
      : []),
  ];
}

/**
 * Both teams' scores in each part of the game that can settle a bet.
 *
 * SGO's second half and fourth quarter leave overtime out. Sportsbooks differ: Pinnacle counts it,
 * Caesars does not, DraftKings lists both. So once a game has gone to overtime those two are left
 * for a person, and they need proof that it did not.
 *
 * A baseball game called early is not known to be short here, for these or for full-game bets.
 */
export function resolvePeriodTeamScores(
  eventResult: Pick<SGOEventResult, 'scoredMarkets' | 'regulationScore'>,
  sportId: string | null,
  fullGame: FullGameTeamScores,
): { period: GamePeriod; home: number; away: number }[] {
  if (fullGame.status === 'conflict') return [];
  const read = (period: GamePeriod) =>
    resolveTeamScores(eventResult.scoredMarkets, sgoPeriodsFor(period, sportId));
  const sameAsFullGame = (scores: { home: number; away: number }) =>
    fullGame.status !== 'ok'
      ? null
      : scores.home === fullGame.home && scores.away === fullGame.away;
  const checks = readRegulationScores(eventResult, sportId).map(sameAsFullGame);
  const noOvertime = checks.includes(true) && !checks.includes(false);

  return GAME_PERIODS.flatMap((period) => {
    if ((period === '2h' || period === '4q') && !noOvertime) return [];
    const scores = read(period);
    if (scores.status !== 'ok') return [];
    const fits =
      fullGame.status !== 'ok' || (scores.home <= fullGame.home && scores.away <= fullGame.away);
    return fits ? [{ period, home: scores.home, away: scores.away }] : [];
  });
}

/** Results that settle full-game team bets: total, moneyline and spread. */
const FULL_GAME_TEAM_RESULT_KEYS = new Set([
  'game_total_ou',
  SGO_MONEYLINE_RESULT_MARKET_KEY,
  SGO_SPREAD_RESULT_MARKET_KEY,
]);

/**
 * True when an NHL game's full-game score isn't proven to be the official one, so the game is
 * held for hand settlement. The regulation score decides:
 *  - not level, and equal to the full-game score: won in regulation.
 *  - level, and the full-game score adds exactly one goal for one team: won in overtime or in
 *    a shootout, which officially counts as one goal.
 *
 * SGO documents that its full-game score includes the shootout. For the NHL it reports the
 * shootout as 1-0, so its full-game score is the official one: true of all 54 shootouts and
 * 112 overtime games compared with the NHL's scores from January to June 2026
 * (WORK-2026122513). A shootout sent goal by goal would add something else, and is held.
 */
function isHockeyScoreUnproven(
  sportId: string | null,
  scores: FullGameTeamScores,
  regulation: SGOEventResult['regulationScore'],
) {
  if (sportId !== 'NHL') return false;
  if (scores.status !== 'ok' || !regulation) return true;
  const added = [scores.home - regulation.home, scores.away - regulation.away];
  return regulation.home === regulation.away
    ? Math.min(...added) !== 0 || Math.max(...added) !== 1
    : added.some((goals) => goals !== 0);
}

const NBA_STARTERS = 5;

/** Players with any number other than 0 in the box score. */
function playersWithStats({ playerStats }: Pick<SGOEventResult, 'playerStats'>): ReadonlySet<string> {
  return new Set(
    playerStats
      .filter(({ stats }) => Object.values(stats).some((value) => value !== 0))
      .map((row) => row.providerParticipantId),
  );
}

/**
 * Who the box score shows played, and who it proves sat out (WORK-2026122514).
 *
 * SGO scores a prop for a player who never played as 0, the same as a player who played and
 * did nothing. Only the box score tells them apart: a player who played has a row with a
 * number in it.
 *
 * A missing row proves someone sat out only when the box score is complete. That is known
 * for the NBA alone, where each team's player points must add up to its score. Overtime and
 * free throws are included in both. No other league's box score has been read, so a 0 with
 * no row there stays unsettled.
 */
export function readPlayerParticipation(
  eventResult: SGOEventResult,
  sportId: string | null,
  teams: Record<'home' | 'away', string>,
  scores: FullGameTeamScores,
): { played: ReadonlySet<string>; appeared: ReadonlySet<string>; satOut: ReadonlySet<string> } {
  const clockKey = sportId === 'NBA' ? 'secondsPlayed' : null;
  // Any number at all beside a player's name is enough to doubt that they sat out.
  const appeared = playersWithStats(eventResult);
  const played = new Set(
    eventResult.playerStats
      .filter(({ providerParticipantId, stats }) =>
        clockKey === null
          ? appeared.has(providerParticipantId)
          : (stats[clockKey] ?? 0) > 0 || (stats['played'] ?? 0) > 0,
      )
      .map((row) => row.providerParticipantId),
  );
  const satOut = new Set<string>();
  const roster = eventResult.resolvedEvent?.players ?? [];
  if (clockKey === null || scores.status !== 'ok' || !teams.home || !teams.away) {
    return { played, appeared, satOut };
  }

  const teamOf = new Map(roster.map((player) => [player.playerId, player.teamId]));
  const complete = (['home', 'away'] as const).every((side) => {
    const rows = eventResult.playerStats.filter(
      (row) => teamOf.get(row.providerParticipantId) === teams[side],
    );
    const points = rows.reduce((sum, row) => sum + (row.stats['points'] ?? 0), 0);
    return (
      points === scores[side] &&
      rows.filter((row) => played.has(row.providerParticipantId)).length >= NBA_STARTERS
    );
  });
  if (complete) {
    for (const { playerId, teamId } of roster) {
      if (!appeared.has(playerId) && (teamId === teams.home || teamId === teams.away)) satOut.add(playerId);
    }
  }
  return { played, appeared, satOut };
}

/** Players the finished game shows on the field: a box score number or a graded prop other than 0. */
function playersSeenPlaying(eventResult: SGOEventResult): ReadonlySet<string> {
  const scored = eventResult.scoredMarkets.flatMap(({ providerParticipantId, score }) =>
    providerParticipantId && Number.isFinite(score) && score !== 0 ? [providerParticipantId] : [],
  );
  return new Set([...playersWithStats(eventResult), ...scored]);
}

interface ResultScoreChange {
  marketKey: string;
  participantId: string | null;
  stored: number;
  reported: number;
}

/**
 * Maps normalized SGO game-line market keys to canonical market_type_ids
 * (the `providerParticipantId === null` path).
 *
 * These must be distinct from player-prop canonical IDs even when the baseMarketKey
 * is the same (e.g. both a player points O/U and a game total normalize to
 * 'points-all-game-ou' - the game-line version maps to 'game_total_ou').
 *
 * UTV2-1889: this table previously held sixteen entries keyed
 * `<league>-<bet>-all-game` (`nba-spread-all-game`, `mlb-ml-all-game`, ...). Not one
 * of them was reachable. `normalizeSgoProviderMarketKey` can only ever emit
 * `<statId>-all-<periodId>-<betTypeId>`, so no payload can produce a key of that
 * shape, and production carries zero rows under any of their canonical ids. They are
 * removed rather than corrected: a league-specific canonical id cannot be derived
 * from the market key alone, and the deferred-work note they carried (naming UTV2-450,
 * "verify the exact key format against live payloads") is answered by this change
 * rather than still outstanding.
 *
 * Only markets whose result semantics are actually implemented are listed. A
 * game-line market that is absent here still writes under its provider key with its
 * raw score, unchanged — which is correct, because a raw score is what it is.
 *
 * Related issues: UTV2-385 (game-line grading schema), UTV2-1889 (this repair)
 */
export const SGO_GAME_LINE_CANONICAL_ID: Record<string, string> = {
  'points-all-game-ou': 'game_total_ou',
  [SGO_MONEYLINE_BASE_MARKET_KEY]: SGO_MONEYLINE_RESULT_MARKET_KEY,
};

/**
 * Per-side moneyline outcomes for one event, derived by comparing the two sides'
 * scores against each other.
 *
 * UTV2-1889: a moneyline outcome does not exist on either row on its own. SGO emits
 * one scored market per side, each carrying that side's raw score, and the winner
 * lives only in the comparison. Writing `actual_value = score` — which is what this
 * resolver did before — stores 7 under a key grading reads as `1 | 0 | 0.5`, so the
 * row is either refused or, worse, silently misread.
 *
 * Returns `null` — never a guess — when the pair cannot be established:
 *  - either side is missing from the payload (a half-scored event)
 *  - a side appears twice with disagreeing scores (a contradictory payload)
 * The caller skips those rows rather than attributing an outcome nothing attested.
 */
export function computeMoneylineOutcomeBySide(
  scoredMarkets: SGOEventResult['scoredMarkets'],
): { home: number; away: number } | null {
  let home: number | null = null;
  let away: number | null = null;

  for (const scoredMarket of scoredMarkets) {
    if (scoredMarket.baseMarketKey !== SGO_MONEYLINE_BASE_MARKET_KEY) {
      continue;
    }
    if (!Number.isFinite(scoredMarket.score)) {
      continue;
    }
    if (scoredMarket.providerSide === 'home') {
      if (home !== null && home !== scoredMarket.score) {
        return null;
      }
      home = scoredMarket.score;
    } else if (scoredMarket.providerSide === 'away') {
      if (away !== null && away !== scoredMarket.score) {
        return null;
      }
      away = scoredMarket.score;
    }
  }

  if (home === null || away === null) {
    return null;
  }
  if (home === away) {
    return { home: 0.5, away: 0.5 };
  }
  return home > away ? { home: 1, away: 0 } : { home: 0, away: 1 };
}

/**
 * Whether the feed says who won a fight. SGO documents a fight's `points` as 1 for the winner
 * and 0 for the loser, and nothing about a draw or a no contest. So anything but exactly one
 * winner and one loser is left for a person, never read as a push. (Checked 2026-12-30)
 */
export function hasClearFightWinner(
  scoredMarkets: SGOEventResult['scoredMarkets'],
): boolean {
  const reported = { home: new Set<number>(), away: new Set<number>() };
  for (const { baseMarketKey, providerSide, providerParticipantId, score } of scoredMarkets) {
    if (baseMarketKey === SGO_MONEYLINE_BASE_MARKET_KEY && providerSide && providerParticipantId === null) {
      reported[providerSide].add(score);
    }
  }
  const home = [...reported.home];
  const away = [...reported.away];
  return (
    home.length === 1 &&
    away.length === 1 &&
    ((home[0] === 1 && away[0] === 0) || (home[0] === 0 && away[0] === 1))
  );
}

/**
 * Maps SGO provider market keys to canonical market_type_ids for player-prop markets.
 *
 * This mirrors the `provider_market_aliases` table (provider='sgo') so that
 * game_results rows are stored with the same key that `pick.market` uses,
 * enabling the grading-service to match them without a provider-specific join.
 *
 * Key format: exact SGO baseMarketKey values as returned in the results feed
 * (verified against live provider_offers.provider_market_key).
 *
 * Full-game keys only. A half or quarter keeps its own key (WORK-2026121512): stored under
 * the full-game key, it would settle a full-game prop on part of a game.
 *
 * Keep in sync with: provider_market_aliases WHERE provider='sgo'
 * Related issue: UTV2-384 (auto-settle E2E proof), UTV2-385 (game-line grading schema)
 */
export const SGO_MARKET_KEY_TO_CANONICAL_ID: Record<string, string> = {
  // NBA / NCAAB — simple stats
  'points-all-game-ou': 'player_points_ou',
  'rebounds-all-game-ou': 'player_rebounds_ou',
  'assists-all-game-ou': 'player_assists_ou',
  'steals-all-game-ou': 'player_steals_ou',
  'blocks-all-game-ou': 'player_blocks_ou',
  'turnovers-all-game-ou': 'player_turnovers_ou',
  // NBA / NCAAB — combo and special (+ format, camelCase as in live feed)
  'threePointersMade-all-game-ou': 'player_3pm_ou',
  'points+rebounds+assists-all-game-ou': 'player_pra_ou',
  'points+rebounds-all-game-ou': 'player_pts_rebs_ou',
  'points+assists-all-game-ou': 'player_pts_asts_ou',
  'rebounds+assists-all-game-ou': 'player_rebs_asts_ou',
  'fantasyScore-all-game-ou': 'player_fantasy_score_ou',
  // MLB batting (camelCase/underscore as in live feed)
  'batting_hits-all-game-ou': 'player_batting_hits_ou',
  'batting_homeRuns-all-game-ou': 'player_batting_home_runs_ou',
  'batting_RBI-all-game-ou': 'player_batting_rbi_ou',
  'batting_totalBases-all-game-ou': 'player_batting_total_bases_ou',
  'batting_singles-all-game-ou': 'player_batting_singles_ou',
  'batting_doubles-all-game-ou': 'player_batting_doubles_ou',
  'batting_triples-all-game-ou': 'player_batting_triples_ou',
  'batting_basesOnBalls-all-game-ou': 'player_batting_walks_ou',
  'batting_hits+runs+rbi-all-game-ou': 'player_batting_hrr_ou',
  // MLB pitching
  'pitching_strikeouts-all-game-ou': 'player_pitching_strikeouts_ou',
  'pitching_outs-all-game-ou': 'player_pitching_outs_ou',
  'pitching_hits-all-game-ou': 'player_pitching_hits_allowed_ou',
  'pitching_earnedRuns-all-game-ou': 'player_pitching_earned_runs_ou',
  // NHL
  'goals+assists-all-game-ou': 'player_hockey_points_ou',
  'shots_onGoal-all-game-ou': 'player_shots_ou',
  'goalie_saves-all-game-ou': 'player_saves_ou',
  // NFL / NCAAF (underscore format as in live feed)
  'passing_yards-all-game-ou': 'player_passing_yards_ou',
  'passing_touchdowns-all-game-ou': 'player_passing_tds_ou',
  'rushing_yards-all-game-ou': 'player_rushing_yards_ou',
  'receiving_yards-all-game-ou': 'player_receiving_yards_ou',
  'receiving_receptions-all-game-ou': 'player_receptions_ou',
};

/** In hockey, SGO's `points` is goals. Goals + assists is `goals+assists`. */
function playerResultKey(sportId: string | null, baseMarketKey: string): string {
  if (sportId === 'NHL' && baseMarketKey === 'points-all-game-ou') {
    return 'player_goals_ou';
  }
  return SGO_MARKET_KEY_TO_CANONICAL_ID[baseMarketKey] ?? baseMarketKey;
}

export interface ResultsResolutionSummary {
  /** Finalized event-results SGO returned (the input set — already filtered to status.finalized upstream). */
  processedEvents: number;
  /** Of those, how many matched an event row with status='completed' (the gate that lets results insert). */
  completedEvents: number;
  insertedResults: number;
  skippedResults: number;
  /**
   * UTV2-1287 diagnostic breakdown of skippedResults at the event gate — isolates
   * WHY a finalized SGO result did not produce game_results:
   *  - skippedEventNotFound: no events row matched providerEventId (external_id mapping miss)
   *  - skippedEventNotCompleted: event row found but status !== 'completed' (status-transition gap)
   * (Per-scored-market skips — invalid market / missing participant — are NOT counted here.)
   */
  skippedEventNotFound: number;
  skippedEventNotCompleted: number;
  /**
   * UTV2-1868: team-sided game-line markets (SGO stat entity `home`/`away`) whose
   * side could not be resolved to an `event_participants` row for the event. These
   * are skipped rather than written participant-less, because a participant-less
   * game-line row cannot say whose score it is and silently collides with the other
   * side under `game_results_game_line_unique_idx`. Counted separately from
   * `skippedResults` so an unresolved side is visible rather than folded into the
   * aggregate.
   */
  skippedTeamSideUnresolved: number;
  /**
   * UTV2-1889: moneyline scored markets skipped because no outcome could be derived
   * for the event — one side absent from the payload, the two sides disagreeing, or
   * the market arriving with no side at all. A moneyline row is only meaningful as
   * `1 | 0 | 0.5`, and there is no honest default, so these are skipped rather than
   * written with a raw score under an outcome key.
   */
  skippedMoneylineOutcomeUnresolved: number;
  /** WORK-2026121512: finalized games whose full-game scores contradict each other. */
  eventsWithConflictingScores: number;
  /** NHL games held for hand settlement because the feed doesn't prove the official score. */
  eventsHeldForShootout: number;
  /**
   * WORK-2026121511: finalized games whose linked teams are not the two the feed names.
   * Only player results are saved for them.
   */
  eventsHeldForTeams: { providerEventId: string; eventName: string; reason: Exclude<TeamCheck, 'confirmed'> }[];
  /**
   * Feed team ids of the games skipped because everything was stored. Both teams of such a
   * game are confirmed, and nothing else in the cycle looks them up. (WORK-2026121527)
   */
  alreadyStoredTeamIds: string[];
  /** Players marked as having sat out the whole game. Their bets are void. (WORK-2026122514) */
  playersSatOut: number;
  /** Zeros not stored because no box score shows the player played. */
  unprovenZeros: number;
  /** Stored results the feed now reports with a different value. The stored one is kept. */
  changedResults: number;
  /** New `results.score_changed` records written; a repeat of the same change adds none. */
  scoreChangeRecords: number;
  /**
   * Games whose every result was already stored. Nothing was written for them, and their
   * teams and players were not looked up again. (WORK-2026121527)
   */
  gamesAlreadyStored: number;
  /** Games skipped without a database request: the feed's answer is the one already handled. */
  gamesUnchanged: number;
  /** Rows actually written. `insertedResults` also counts rows that were already there. */
  newResults: number;
  errors: number;
  /**
   * UTV2-1297 per-step phase timing breakdown (ms) for the results-resolve path.
   * Accumulated across all candidates so a slow step is visible at the cycle level.
   *  - resultsEventLookup:       total time in events.findByExternalId across all candidates
   *  - resultsParticipantLookup: total time in participants.listByExternalIds (cache misses only)
   *  - resultsInsertGameResults: total time in gradeResults.insertMany across all games
   *  - resultsPerCandidateTotal: wall-clock time for the entire per-candidate loop
   */
  phaseTimings: {
    resultsEventLookup: number;
    resultsParticipantLookup: number;
    resultsInsertGameResults: number;
    resultsPerCandidateTotal: number;
  };
}

export interface ResolveResultsOptions {
  /** Stops the work between games. Each game's results are written in one step. */
  signal?: AbortSignal | undefined;
  /**
   * Stores the game, its teams and its players. Called only for a game with something
   * left to save. An error here fails the cycle. (WORK-2026121527)
   * `playedIds` are the feed ids of the players the finished game shows playing.
   */
  resolveEntities?: (event: SGOResolvedEvent, playedIds: ReadonlySet<string>) => Promise<void>;
  /** Skips finished games that need nothing more. Shared across polls by the runner. */
  finishedGames?: FinishedGameMemory | undefined;
}

/** Whether the two linked teams are the two the feed names. (WORK-2026121511) */
type TeamCheck = 'confirmed' | 'unknown_team' | 'wrong_link';

interface PlannedResult {
  row: GradeResultInsertInput;
  /** The game's scores or teams are in doubt: compare with what is stored, write nothing. */
  held: boolean;
}

interface PlannableEvent {
  id: string;
  event_name: string;
  sport_id: string | null;
  status: string;
  metadata: unknown;
}

/** What one finished game should have stored, worked out without writing anything. */
interface GamePlan {
  event: { id: string; event_name: string };
  results: PlannedResult[];
  /** Rows that are not stored yet. */
  missing: GradeResultInsertInput[];
  /** What the feed reports for each stored result, also when it is the stored value. */
  changes: ResultScoreChange[];
  /** The changes include one read from team scores that are not good enough to store. */
  changedInDoubt: boolean;
  heldBecause: 'conflicting_scores' | 'possible_shootout' | 'no_clear_winner' | null;
  teamCheck: TeamCheck;
  /** A team or player was not found, or a team link is wrong. Storing them again may fix it. */
  unresolved: boolean;
  skippedResults: number;
  skippedTeamSideUnresolved: number;
  skippedMoneylineOutcomeUnresolved: number;
  playersSatOut: number;
  unprovenZeros: number;
  warnings: string[];
}

export async function resolveAndInsertResults(
  eventResults: SGOEventResult[],
  repositories: Pick<
    IngestorRepositoryBundle,
    'events' | 'participants' | 'gradeResults' | 'eventParticipants'
  > &
    Partial<Pick<IngestorRepositoryBundle, 'runs'>>,
  logger?: Pick<Console, 'warn' | 'info'>,
  options: ResolveResultsOptions = {},
): Promise<ResultsResolutionSummary> {
  // UTV2-1297: per-step timing accumulators for the results-resolve path.
  // Accumulated across all candidates so the phase timings log in ingest-league.ts
  // shows where the 240s per-league deadline is being consumed.
  const innerTimings = {
    resultsEventLookup: 0,
    resultsParticipantLookup: 0,
    resultsInsertGameResults: 0,
    resultsPerCandidateTotal: 0,
  };

  const summary: ResultsResolutionSummary = {
    processedEvents: eventResults.length,
    completedEvents: 0,
    insertedResults: 0,
    skippedResults: 0,
    skippedEventNotFound: 0,
    skippedEventNotCompleted: 0,
    skippedTeamSideUnresolved: 0,
    skippedMoneylineOutcomeUnresolved: 0,
    eventsWithConflictingScores: 0,
    eventsHeldForShootout: 0,
    eventsHeldForTeams: [],
    alreadyStoredTeamIds: [],
    playersSatOut: 0,
    unprovenZeros: 0,
    changedResults: 0,
    scoreChangeRecords: 0,
    gamesAlreadyStored: 0,
    gamesUnchanged: 0,
    newResults: 0,
    errors: 0,
    phaseTimings: innerTimings,
  };

  const participantByProviderId = new Map<
    string,
    { id: string; participant_type: string; metadata: Record<string, unknown> } | null
  >();

  // UTV2-1868: per-event home/away participant ids, resolved lazily from
  // event_participants.role and reused across every scored market on that event.
  const sideParticipantsByEventId = new Map<
    string,
    { home: string | null; away: string | null }
  >();
  const resolveSideParticipantId = async (
    eventId: string,
    side: 'home' | 'away',
  ): Promise<string | null> => {
    let sides = sideParticipantsByEventId.get(eventId);
    if (sides === undefined) {
      const rows = await repositories.eventParticipants.listByEvent(eventId);
      // WORK-2026121512: an old wrong link is never removed when the right team is
      // linked later, so a side with two teams has no known team. Nor does a game
      // whose two sides are one team.
      const teamOn = (role: 'home' | 'away') => {
        const ids = new Set(
          rows.filter((row) => row.role === role).map((row) => row.participant_id),
        );
        const [id] = ids;
        return ids.size === 1 && id ? id : null;
      };
      const home = teamOn('home');
      const away = teamOn('away');
      sides = home === away ? { home: null, away: null } : { home, away };
      sideParticipantsByEventId.set(eventId, sides);
    }
    return sides[side];
  };

  const teamIdOn = (
    event: PlannableEvent,
    eventResult: SGOEventResult,
    side: 'home' | 'away',
  ): string => {
    const metadata = event.metadata as Record<string, unknown> | null | undefined;
    const reported =
      eventResult.resolvedEvent?.teams[side]?.teamId ?? metadata?.[`${side}_team_external_id`];
    return typeof reported === 'string' ? reported.trim() : '';
  };

  // WORK-2026121511: an old wrong link would receive this game's result, and a total
  // settles through the same links. So each side's one linked team must be the catalog
  // team that carries the feed's own id. Call after `loadParticipants`.
  const checkTeams = async (
    event: PlannableEvent,
    eventResult: SGOEventResult,
  ): Promise<TeamCheck> => {
    let outcome: TeamCheck = 'confirmed';
    if (isOnePersonSideSport(event.sport_id)) {
      const people = eventResult.resolvedEvent && readOnePersonSideIds(eventResult.resolvedEvent);
      if (!people) return 'unknown_team';
      await loadParticipants([people.home, people.away]);
      for (const side of ['home', 'away'] as const) {
        const person = participantByProviderId.get(people[side]);
        if (person?.participant_type !== 'player') return 'unknown_team';
        // A replaced opponent stays linked beside the new one, so that side has no known fighter.
        if (person.id !== (await resolveSideParticipantId(event.id, side))) outcome = 'wrong_link';
      }
      return outcome;
    }
    for (const side of ['home', 'away'] as const) {
      const teamId = teamIdOn(event, eventResult, side);
      const team = teamId ? participantByProviderId.get(teamId) : null;
      if (teamId && team?.participant_type !== 'team') {
        return 'unknown_team';
      }
      if (!team || team.id !== (await resolveSideParticipantId(event.id, side))) {
        outcome = 'wrong_link';
      }
    }
    return outcome;
  };

  // WORK-2026121512: a corrected score never rewrites the stored result and never
  // resettles a pick. It leaves one record naming the game, for a person to act on.
  // Each change is recorded once, however often it is polled. A record whose run never
  // reached `succeeded` still counts: it already names the game.
  // WORK-2026122613: a change is measured against what the feed last reported, not against
  // the stored value. A score that goes back is a change too, and a person may have settled
  // the pick on the value it left.
  let lastReported: Map<string, LastReported> | undefined;
  /** This game has a change that is recorded only on a later poll. */
  let changeIsWaiting = false;
  const recordScoreChange = async (
    event: { id: string; event_name: string },
    providerEventId: string,
    reported: ResultScoreChange[],
    heldBecause: 'teams_not_confirmed' | NonNullable<GamePlan['heldBecause']> | null,
  ): Promise<boolean> => {
    if (!repositories.runs) {
      if (reported.some(isDifferent)) {
        logger?.warn?.(
          `[results-resolver] score changed for event ${providerEventId}, but no run store was supplied to record it`,
        );
      }
      return false;
    }
    lastReported ??= readLastReported(
      await repositories.runs.listByType(
        RESULT_SCORE_CHANGED_RUN_TYPE,
        SCORE_CHANGE_LOOKBACK_ROWS,
      ),
    );
    const known = lastReported;
    const byResult = new Map<string, ResultScoreChange[]>();
    for (const change of reported) {
      const key = resultKey(event.id, change);
      byResult.set(key, [...(byResult.get(key) ?? []), change]);
    }
    const unrecorded: ResultScoreChange[] = [];
    for (const [key, values] of byResult) {
      const last = known.get(key);
      const stored = values[0]!.stored;
      const current = last?.current ?? new Set([stored]);
      const moved = values.filter((change) => !current.has(change.reported));
      // Fewer values than before is a change too: the feed has settled on one of them.
      if (moved.length === 0 && values.length === current.size) continue;
      const seenBefore = moved.every(
        (change) => change.reported === stored || last?.seen.has(change.reported),
      );
      if (last && seenBefore && Date.now() - last.recordedAt < REPEATED_VALUE_WAIT_MS) {
        changeIsWaiting = true;
        continue;
      }
      unrecorded.push(...values);
    }
    if (unrecorded.length === 0) {
      return false;
    }
    unrecorded.sort((left, right) =>
      `${left.marketKey}|${left.participantId ?? ''}`.localeCompare(
        `${right.marketKey}|${right.participantId ?? ''}`,
      ),
    );
    const details = {
      eventId: event.id,
      providerEventId,
      eventName: event.event_name,
      changeKeys: unrecorded.map((change) => `${resultKey(event.id, change)}|${change.reported}`),
      changes: unrecorded,
      // Set when the feed's own scores were in doubt, so the change may not be real.
      heldBecause,
      action: 'stored results kept; check any settled picks by hand',
    };
    const run = await repositories.runs.startRun({
      runType: RESULT_SCORE_CHANGED_RUN_TYPE,
      actor: 'results-resolver',
      details,
    });
    const recordedAt = Date.now();
    for (const change of unrecorded) {
      const key = resultKey(event.id, change);
      known.set(key, {
        recordedAt,
        current: new Set(byResult.get(key)!.map((value) => value.reported)),
        seen: new Set([...(known.get(key)?.seen ?? []), change.reported]),
      });
    }
    await repositories.runs.completeRun({
      runId: run.id,
      status: 'succeeded',
      details,
    });
    logger?.warn?.(
      `[results-resolver] score changed after it was stored: ${event.event_name} ` +
        `(${providerEventId}), ${unrecorded.length} results; stored values kept`,
    );
    return true;
  };

  const storedByEventId = new Map<string, GradeResultRecord[]>();
  const loadStored = async (eventId: string): Promise<GradeResultRecord[]> => {
    let stored = storedByEventId.get(eventId);
    if (!stored) {
      stored = await repositories.gradeResults.listByEvent(eventId);
      storedByEventId.set(eventId, stored);
    }
    return stored;
  };

  /** Finds the teams and players this game needs that are not known yet, in one request. */
  const loadParticipants = async (providerIds: Iterable<string | null | undefined>) => {
    const unknown = new Set<string>();
    for (const providerParticipantId of providerIds) {
      if (
        typeof providerParticipantId === 'string' &&
        providerParticipantId.length > 0 &&
        !participantByProviderId.has(providerParticipantId)
      ) {
        unknown.add(providerParticipantId);
      }
    }
    if (unknown.size === 0) {
      return;
    }
    const startMs = Date.now();
    const rows = await repositories.participants.listByExternalIds([...unknown]);
    innerTimings.resultsParticipantLookup += Date.now() - startMs;
    for (const id of unknown) {
      participantByProviderId.set(id, null);
    }
    for (const row of rows) {
      if (row.external_id !== null) {
        participantByProviderId.set(row.external_id, {
          id: row.id,
          participant_type: row.participant_type,
          metadata: (row.metadata as Record<string, unknown> | null) ?? {},
        });
      }
    }
  };

  const findEvent = async (providerEventId: string) => {
    const startMs = Date.now();
    const event = await repositories.events.findByExternalId(providerEventId);
    innerTimings.resultsEventLookup += Date.now() - startMs;
    return event;
  };

  const planGame = async (
    eventResult: SGOEventResult,
    event: PlannableEvent,
  ): Promise<GamePlan> => {
    const now = new Date().toISOString();
    // UTV2-1889: derived once per event — the outcome is a property of the pair of
    // sides, not of either scored market, so it cannot be computed inside the loop.
    const moneylineOutcomeBySide = computeMoneylineOutcomeBySide(
      eventResult.scoredMarkets,
    );
    const isFight = isOnePersonSideSport(event.sport_id);
    const teamScores = resolveFullGameTeamScores(eventResult.scoredMarkets);
    const heldBecause = isFight
      ? hasClearFightWinner(eventResult.scoredMarkets)
        ? null
        : ('no_clear_winner' as const)
      : teamScores.status === 'conflict'
        ? ('conflicting_scores' as const)
        : isHockeyScoreUnproven(
              event.sport_id?.toUpperCase() ?? null,
              teamScores,
              eventResult.regulationScore,
            )
          ? ('possible_shootout' as const)
          : null;
    await loadParticipants([
      teamIdOn(event, eventResult, 'home'),
      teamIdOn(event, eventResult, 'away'),
      ...eventResult.scoredMarkets.map((market) => market.providerParticipantId),
      ...(eventResult.unscoredPlayerIds ?? []),
    ]);
    const teamCheck = await checkTeams(event, eventResult);
    const participation = readPlayerParticipation(
      eventResult,
      event.sport_id?.toUpperCase() ?? null,
      { home: teamIdOn(event, eventResult, 'home'), away: teamIdOn(event, eventResult, 'away') },
      teamScores,
    );
    /** Players with a prop SGO grades, by the id they are stored under. */
    const pricedPlayers = new Map<string, string>();

    const plan: GamePlan = {
      event,
      results: [],
      missing: [],
      changes: [],
      changedInDoubt: false,
      heldBecause,
      teamCheck,
      // A held game is never treated as already stored, so its teams are linked again.
      unresolved: teamCheck !== 'confirmed',
      skippedResults: 0,
      skippedTeamSideUnresolved: 0,
      skippedMoneylineOutcomeUnresolved: 0,
      playersSatOut: 0,
      unprovenZeros: 0,
      warnings: [],
    };
    if (heldBecause === 'conflicting_scores') {
      plan.warnings.push(
        `[results-resolver] full-game scores disagree for event ` +
          `${eventResult.providerEventId}; writing no total, moneyline or spread result`,
      );
    }
    if (heldBecause === 'no_clear_winner') {
      plan.unresolved = true;
      plan.warnings.push(
        `[results-resolver] no clear winner for fight ${eventResult.providerEventId}; ` +
          'writing no result, settle its picks by hand',
      );
    }
    if (teamCheck !== 'confirmed') {
      plan.warnings.push(
        `[results-resolver] teams not confirmed (${teamCheck}) for event ` +
          `${eventResult.providerEventId}; writing player results only`,
      );
    }
    const planLogger = {
      warn: (message: string) => {
        plan.warnings.push(message);
      },
      info: () => {},
    };
    const addResult = (
      participantId: string | null,
      marketKey: string,
      actualValue: number,
      isPlayerResult = false,
      unproven = false,
    ) => {
      plan.results.push({
        row: {
          eventId: event.id,
          participantId,
          marketKey,
          actualValue,
          source: 'sgo',
          sourcedAt: now,
        },
        held:
          unproven ||
          (!isPlayerResult &&
            (teamCheck !== 'confirmed' ||
              (heldBecause !== null && FULL_GAME_TEAM_RESULT_KEYS.has(marketKey)))),
      });
    };

    for (const scoredMarket of eventResult.scoredMarkets) {
      if (
        !isValidScoredMarket(
          scoredMarket,
          eventResult.providerEventId,
          planLogger,
        )
      ) {
        plan.skippedResults += 1;
        continue;
      }
      // A fight's `points` says who won and nothing else, so it is never a total, a spread or
      // a fighter's own number.
      if (
        isFight &&
        (scoredMarket.providerParticipantId !== null ||
          scoredMarket.baseMarketKey !== SGO_MONEYLINE_BASE_MARKET_KEY)
      ) {
        continue;
      }

      if (scoredMarket.providerParticipantId === null) {
        const canonicalMarketKey =
          SGO_GAME_LINE_CANONICAL_ID[scoredMarket.baseMarketKey] ??
          scoredMarket.baseMarketKey;

        // UTV2-1868: a game-line market whose SGO stat entity is `home` or `away`
        // is one team's score, not the game's. Writing it with participant_id NULL
        // makes it indistinguishable from the other side and collides with it under
        // game_results_game_line_unique_idx — where the duplicate is swallowed and
        // the second team's score is lost. Resolve the side, or skip: an ambiguous
        // NULL row is worse than no row, because grading cannot detect it.
        let participantId: string | null = null;
        if (scoredMarket.providerSide) {
          participantId = await resolveSideParticipantId(
            event.id,
            scoredMarket.providerSide,
          );
          if (!participantId) {
            plan.warnings.push(
              `[results-resolver] unresolved ${scoredMarket.providerSide} participant ` +
                `for event ${eventResult.providerEventId} market ${scoredMarket.oddId}; ` +
                'skipping rather than writing a participant-less game-line row',
            );
            plan.skippedTeamSideUnresolved += 1;
            plan.unresolved = true;
            continue;
          }
        }

        // UTV2-1889: a moneyline is stored as an outcome, never as a score. Both
        // preconditions below are refusals rather than fallbacks — an unattributed
        // or unresolved moneyline row is exactly the shape grading cannot detect as
        // wrong, because 1 and 0 are also plausible scores.
        let actualValue = scoredMarket.score;
        if (canonicalMarketKey === SGO_MONEYLINE_RESULT_MARKET_KEY) {
          if (!scoredMarket.providerSide || !participantId) {
            plan.warnings.push(
              `[results-resolver] moneyline market ${scoredMarket.oddId} for event ` +
                `${eventResult.providerEventId} carries no resolved side; skipping ` +
                'rather than storing a raw score under an outcome key',
            );
            plan.skippedMoneylineOutcomeUnresolved += 1;
            continue;
          }
          if (isFight) {
            // 1 won and 0 lost. Without a clear winner this is only compared with what is
            // stored, so a win the feed later takes back is still reported.
            addResult(participantId, canonicalMarketKey, scoredMarket.score);
            if (heldBecause) plan.skippedMoneylineOutcomeUnresolved += 1;
            continue;
          }
          if (!moneylineOutcomeBySide) {
            plan.warnings.push(
              `[results-resolver] no moneyline outcome derivable for event ` +
                `${eventResult.providerEventId} (both sides' scores are required ` +
                `and must agree); skipping ${scoredMarket.oddId}`,
            );
            plan.skippedMoneylineOutcomeUnresolved += 1;
            continue;
          }
          actualValue = moneylineOutcomeBySide[scoredMarket.providerSide];
        }

        addResult(participantId, canonicalMarketKey, actualValue);
        continue;
      }

      const participant = participantByProviderId.get(
        scoredMarket.providerParticipantId,
      );
      if (!participant) {
        plan.skippedResults += 1;
        plan.unresolved = true;
        continue;
      }

      const unproven =
        scoredMarket.score === 0 &&
        !participation.played.has(scoredMarket.providerParticipantId);
      pricedPlayers.set(participant.id, scoredMarket.providerParticipantId);
      if (unproven) plan.unprovenZeros += 1;
      addResult(
        participant.id,
        playerResultKey(event.sport_id?.toUpperCase() ?? null, scoredMarket.baseMarketKey),
        scoredMarket.score,
        true,
        unproven,
      );
      // SGO counts a pitcher's outs, never innings. Three outs are an inning.
      if (scoredMarket.baseMarketKey === 'pitching_outs-all-game-ou') {
        addResult(
          participant.id,
          'player_pitching_innings_ou',
          Math.round((scoredMarket.score / 3) * 100) / 100,
          true,
          unproven,
        );
      }
    }

    // SGO no longer sends a score for someone who did not play, so the box score decides for
    // them too. A player who did play is only waiting for a score. (WORK-2026122708)
    for (const providerParticipantId of eventResult.unscoredPlayerIds ?? []) {
      const participant = participantByProviderId.get(providerParticipantId);
      if (participant) {
        pricedPlayers.set(participant.id, providerParticipantId);
      } else if (participation.satOut.has(providerParticipantId)) {
        plan.unresolved = true;
      }
    }

    // A score for a player the box score left out contradicts it, so nothing is claimed.
    for (const [participantId, providerParticipantId] of pricedPlayers) {
      const scored = plan.results.some(
        ({ row }) => row.participantId === participantId && row.actualValue !== 0,
      );
      if (participation.satOut.has(providerParticipantId) && !scored) {
        plan.playersSatOut += 1;
        addResult(participantId, PLAYER_DID_NOT_PLAY_RESULT_KEY, 1, true);
      }
    }

    if (!isFight && teamScores.status === 'ok') {
      const homeId = await resolveSideParticipantId(event.id, 'home');
      const awayId = await resolveSideParticipantId(event.id, 'away');
      const homeMargin = teamScores.home - teamScores.away;
      for (const [participantId, actualValue] of [
        [homeId, homeMargin],
        // `0 - x` rather than `-x`, so a level game stores 0 and not -0.
        [awayId, 0 - homeMargin],
      ] as const) {
        if (!participantId) {
          plan.unresolved = true;
          continue;
        }
        addResult(participantId, SGO_SPREAD_RESULT_MARKET_KEY, actualValue);
      }
    }

    const sportId = event.sport_id?.toUpperCase() ?? null;
    const teamIds = {
      home: await resolveSideParticipantId(event.id, 'home'),
      away: await resolveSideParticipantId(event.id, 'away'),
    };
    // A fight has a winner and no score, so it has no parts to settle or compare.
    const periodScores = isFight ? [] : resolvePeriodTeamScores(eventResult, sportId, teamScores);
    for (const { period, home, away } of periodScores) {
      addResult(null, periodResultKey(period, 'total'), home + away);
      for (const [side, own, other] of [['home', home, away], ['away', away, home]] as const) {
        const participantId = teamIds[side];
        if (!participantId) {
          plan.unresolved = true;
          continue;
        }
        addResult(participantId, periodResultKey(period, 'spread'), own - other);
        addResult(participantId, periodResultKey(period, 'moneyline'), winValue(own, other));
      }
    }

    // Scores that can't be stored may still contradict what was stored earlier. The raw rows
    // carry other keys than the results bets settle on, so those results are compared here.
    const inDoubt: GradeResultInsertInput[] = [];
    const doubt = (participantId: string | null, marketKey: string, actualValue: number) =>
      inDoubt.push({ eventId: event.id, participantId, marketKey, actualValue, source: 'sgo', sourcedAt: now });
    const doubtTeams = (
      readings: readonly { home: number; away: number }[],
      spreadKey: string,
      moneylineKey: string,
    ) => {
      for (const { home, away } of readings) {
        for (const [side, own, other] of [['home', home, away], ['away', away, home]] as const) {
          const participantId = teamIds[side];
          if (!participantId) continue;
          doubt(participantId, spreadKey, own - other);
          doubt(participantId, moneylineKey, winValue(own, other));
        }
      }
    };
    if (!isFight && teamScores.status === 'conflict') {
      doubtTeams(
        possibleScores(readReportedScores(eventResult.scoredMarkets, ['game'])),
        SGO_SPREAD_RESULT_MARKET_KEY,
        SGO_MONEYLINE_RESULT_MARKET_KEY,
      );
    }
    for (const period of isFight ? [] : GAME_PERIODS) {
      if (periodScores.some((scores) => scores.period === period)) continue;
      const reported = readReportedScores(eventResult.scoredMarkets, sgoPeriodsFor(period, sportId));
      const readings = possibleScores(reported);
      // A result stored before the feed showed overtime. Some sportsbooks add the overtime
      // points, so the bet stands only when it ends the same way with them.
      if ((period === '2h' || period === '4q') && teamScores.status === 'ok') {
        const [plain, ...others] = readings;
        for (const regulation of plain && others.length === 0
          ? readRegulationScores(eventResult, sportId)
          : []) {
          readings.push({
            home: plain!.home + teamScores.home - regulation.home,
            away: plain!.away + teamScores.away - regulation.away,
          });
        }
      }
      doubtTeams(readings, periodResultKey(period, 'spread'), periodResultKey(period, 'moneyline'));
      for (const { home, away } of readings) {
        doubt(null, periodResultKey(period, 'total'), home + away);
      }
      for (const total of reported.totals) doubt(null, periodResultKey(period, 'total'), total);
    }

    // Compare the whole game with what is stored. This is how a corrected score is
    // noticed, and how a game that was only partly saved is finished.
    const keyOf = (participantId: string | null, marketKey: string) =>
      `${participantId ?? ''}|${marketKey}`;
    const latest = new Map<string, { source: string; actual_value: unknown }>();
    const storedHere = new Set<string>();
    for (const record of await loadStored(event.id)) {
      const key = keyOf(record.participant_id, record.market_key);
      if (!latest.has(key)) {
        latest.set(key, record);
      }
      if (record.source === 'sgo') {
        storedHere.add(key);
      }
    }
    for (const { row, held } of plan.results) {
      const key = keyOf(row.participantId, row.marketKey);
      if (!held && !storedHere.has(key)) {
        plan.missing.push(row);
        storedHere.add(key);
        latest.set(key, { source: row.source, actual_value: row.actualValue });
      }
      noteChange(plan.changes, row, latest.get(key));
    }
    for (const row of inDoubt) {
      const stored = latest.get(keyOf(row.participantId, row.marketKey));
      noteChange(plan.changes, row, stored);
      if (stored?.source === 'sgo' && Number(stored.actual_value) !== row.actualValue) {
        plan.changedInDoubt = true;
      }
    }
    // A player marked as sitting out whom the feed now shows playing. The feed may have dropped
    // their props since, so the box score is read against every stored mark. A score that is
    // not 0 says the same when the box score has no row for them.
    const marked = [...latest.keys()].some((key) => key.endsWith(`|${PLAYER_DID_NOT_PLAY_RESULT_KEY}`));
    const contradicting = new Set<string>(marked ? participation.appeared : []);
    for (const { providerParticipantId, score } of marked ? eventResult.scoredMarkets : []) {
      if (providerParticipantId && score !== 0) contradicting.add(providerParticipantId);
    }
    await loadParticipants(contradicting);
    for (const providerParticipantId of contradicting) {
      const participantId = participantByProviderId.get(providerParticipantId)?.id;
      if (!participantId) continue;
      noteChange(
        plan.changes,
        {
          eventId: event.id,
          participantId,
          marketKey: PLAYER_DID_NOT_PLAY_RESULT_KEY,
          actualValue: 0,
          source: 'sgo',
          sourcedAt: now,
        },
        latest.get(keyOf(participantId, PLAYER_DID_NOT_PLAY_RESULT_KEY)),
      );
    }
    return plan;
  };

  const loopStartMs = Date.now();
  for (const eventResult of eventResults) {
    options.signal?.throwIfAborted();

    const unchanged = options.finishedGames?.recall(eventResult);
    if (unchanged) {
      summary.gamesUnchanged += 1;
      summary.completedEvents += 1;
      summary.insertedResults += unchanged.insertedResults;
      summary.skippedResults += unchanged.skippedResults;
      summary.alreadyStoredTeamIds.push(...unchanged.teamIds);
      continue;
    }
    changeIsWaiting = false;

    let ready: { event: PlannableEvent; plan: GamePlan } | null = null;
    if (eventResult.resolvedEvent && options.resolveEntities) {
      const playedIds = playersSeenPlaying(eventResult);
      if (mapSGOStatus(eventResult.status) === 'completed') {
        try {
          const event = await findEvent(eventResult.providerEventId);
          if (event?.status === 'completed') {
            const plan = await planGame(eventResult, event);
            await loadParticipants(playedIds);
            const hasTeamNews = hasNewTeamEvidence(
              eventResult.resolvedEvent,
              playedIds,
              (playerId) => participantByProviderId.get(playerId)?.metadata ?? null,
            );
            if (!plan.unresolved && plan.missing.length === 0 && !hasTeamNews) {
              ready = { event, plan };
            }
          }
        } catch {
          // Not known to be stored, so it is processed in full below.
        }
      }
      if (ready) {
        summary.gamesAlreadyStored += 1;
        summary.alreadyStoredTeamIds.push(
          teamIdOn(ready.event, eventResult, 'home'),
          teamIdOn(ready.event, eventResult, 'away'),
        );
      } else {
        options.signal?.throwIfAborted();
        await options.resolveEntities(eventResult.resolvedEvent, playedIds);
        // Teams and players may exist now that did not before, and this game's players may have
        // moved, so a later game of this batch must read them again.
        sideParticipantsByEventId.clear();
        for (const { playerId } of eventResult.resolvedEvent.players) {
          participantByProviderId.delete(playerId);
        }
        for (const [id, participant] of participantByProviderId) {
          if (participant === null) participantByProviderId.delete(id);
        }
      }
    }

    try {
      const event =
        ready?.event ?? (await findEvent(eventResult.providerEventId));

      if (
        !event ||
        event.status !== 'completed' ||
        eventResult.status?.cancelled === true ||
        // Delayed and never started: no result, even if the row is already completed.
        (eventResult.status?.delayed === true && !eventResult.status.started)
      ) {
        // UTV2-1287: attribute the skip so the funnel log can distinguish a
        // mapping miss (no events row) from a status-transition gap (row exists
        // but never reached 'completed'). Both still count toward skippedResults.
        summary.skippedResults += eventResult.scoredMarkets.length;
        if (!event) {
          summary.skippedEventNotFound += 1;
        } else {
          summary.skippedEventNotCompleted += 1;
        }
        continue;
      }

      summary.completedEvents += 1;
      const plan = ready?.plan ?? (await planGame(eventResult, event));
      for (const warning of plan.warnings) {
        logger?.warn?.(warning);
      }
      if (plan.heldBecause === 'conflicting_scores') {
        summary.eventsWithConflictingScores += 1;
      } else if (plan.heldBecause === 'possible_shootout') {
        summary.eventsHeldForShootout += 1;
      }
      if (plan.teamCheck !== 'confirmed') {
        summary.eventsHeldForTeams.push({
          providerEventId: eventResult.providerEventId,
          eventName: event.event_name,
          reason: plan.teamCheck,
        });
      }
      summary.skippedResults +=
        plan.skippedResults + plan.results.filter(({ held }) => held).length;
      summary.skippedTeamSideUnresolved += plan.skippedTeamSideUnresolved;
      summary.skippedMoneylineOutcomeUnresolved +=
        plan.skippedMoneylineOutcomeUnresolved;
      summary.playersSatOut += plan.playersSatOut;
      summary.unprovenZeros += plan.unprovenZeros;

      let refused = 0;
      if (plan.missing.length > 0) {
        const insertStartMs = Date.now();
        const alreadyThere = await repositories.gradeResults.insertMany(
          plan.missing,
          (row, reason) => {
            refused += 1;
            logger?.warn?.(
              `[results-resolver] result refused for event ${eventResult.providerEventId}: ` +
                `market=${row.marketKey} participant=${row.participantId ?? 'none'} value=${row.actualValue}: ${reason}`,
            );
          },
        );
        innerTimings.resultsInsertGameResults += Date.now() - insertStartMs;
        summary.newResults += plan.missing.length - alreadyThere.length - refused;
        summary.errors += refused;
        // Another writer stored these first, so compare with its values.
        for (const record of alreadyThere) {
          const row = plan.missing.find(
            (candidate) =>
              candidate.marketKey === record.market_key &&
              candidate.participantId === record.participant_id,
          );
          if (row) noteChange(plan.changes, row, record);
        }
      }
      summary.insertedResults += plan.results.filter(({ held }) => !held).length - refused;

      summary.changedResults += plan.changes.filter(isDifferent).length;
      if (
        plan.changes.length > 0 &&
        (await recordScoreChange(
          event,
          eventResult.providerEventId,
          plan.changes,
          plan.teamCheck !== 'confirmed'
            ? 'teams_not_confirmed'
            : (plan.heldBecause ?? (plan.changedInDoubt ? 'conflicting_scores' : null)),
        ))
      ) {
        summary.scoreChangeRecords += 1;
      }

      // Nothing is left to do for a game stored in full, or for one whose teams our catalog
      // does not have: its results can't be used until the catalog has them.
      if (
        (ready || (plan.teamCheck === 'unknown_team' && plan.skippedResults === 0)) &&
        plan.missing.length === 0 &&
        !changeIsWaiting &&
        !plan.changes.some(isDifferent)
      ) {
        const held = plan.results.filter((result) => result.held).length;
        options.finishedGames?.remember(eventResult, {
          insertedResults: plan.results.length - held,
          skippedResults: plan.skippedResults + held,
          teamIds: ready
            ? [teamIdOn(event, eventResult, 'home'), teamIdOn(event, eventResult, 'away')]
            : [],
        });
      }
    } catch (error) {
      summary.errors += 1;
      logger?.warn?.(
        `Failed to resolve SGO results for event ${eventResult.providerEventId}: ${
          error instanceof Error ? error.message : 'unknown error'
        }`,
      );
    } finally {
      storedByEventId.clear();
    }
  }
  innerTimings.resultsPerCandidateTotal = Date.now() - loopStartMs;

  // UTV2-1287 finalization/results funnel telemetry. Emitted once per
  // resolveAndInsertResults call so a prod log scan can localize where the
  // game_results pipeline breaks for a slate, without any behavior change:
  //   finalized_results_in  = SGO-finalized events handed to the resolver
  //   completed             = matched an events row with status='completed'
  //   inserted              = game_results rows written
  //   skipped_event_not_found / skipped_event_not_completed = the two gate misses
  //   errors                = per-event resolution failures (caught, non-fatal)
  // Correlate with the existing `[ingestor] finalized-repoll league=… candidates=N`
  // line: candidates(N) vs finalized_results_in(M) reveals SGO-not-finalized = N−M.
  logger?.info?.(
    `[results-telemetry] finalized_results_in=${summary.processedEvents} ` +
      `completed=${summary.completedEvents} inserted=${summary.insertedResults} ` +
      `skipped_event_not_found=${summary.skippedEventNotFound} ` +
      `skipped_event_not_completed=${summary.skippedEventNotCompleted} ` +
      `skipped_markets=${summary.skippedResults} ` +
      `skipped_team_side_unresolved=${summary.skippedTeamSideUnresolved} ` +
      `skipped_moneyline_outcome_unresolved=${summary.skippedMoneylineOutcomeUnresolved} ` +
      `events_conflicting_scores=${summary.eventsWithConflictingScores} ` +
      `events_held_for_shootout=${summary.eventsHeldForShootout} ` +
      `events_held_for_teams=${summary.eventsHeldForTeams.length} ` +
      `players_sat_out=${summary.playersSatOut} ` +
      `unproven_zeros=${summary.unprovenZeros} ` +
      `changed_results=${summary.changedResults} ` +
      `games_already_stored=${summary.gamesAlreadyStored} ` +
      `games_unchanged=${summary.gamesUnchanged} ` +
      `new_results=${summary.newResults} ` +
      `errors=${summary.errors} ` +
      `phase_timings_ms=${JSON.stringify(innerTimings)}`,
  );

  return summary;
}

/** What the feed last reported for one stored result, from the change records. */
interface LastReported {
  recordedAt: number;
  /** Usually one value. More when the feed gave several at once. */
  current: Set<number>;
  /** Every value on record. */
  seen: Set<number>;
}

const isDifferent = (change: ResultScoreChange) => change.reported !== change.stored;

const resultKey = (
  eventId: string,
  result: Pick<ResultScoreChange, 'marketKey' | 'participantId'>,
) => `${eventId}|${result.marketKey}|${result.participantId ?? ''}`;

/** `runs` is newest first, so the first record that names a result is its latest. */
function readLastReported(
  runs: readonly { started_at: string; details: unknown }[],
): Map<string, LastReported> {
  const last = new Map<string, LastReported>();
  for (const run of runs) {
    const { eventId, changes } = (run.details ?? {}) as {
      eventId?: unknown;
      changes?: unknown;
    };
    if (typeof eventId !== 'string' || !Array.isArray(changes)) continue;
    const newHere = new Set<string>();
    for (const change of changes as ResultScoreChange[]) {
      const key = resultKey(eventId, change);
      let known = last.get(key);
      if (!known) {
        known = { recordedAt: Date.parse(run.started_at), current: new Set(), seen: new Set() };
        last.set(key, known);
        newHere.add(key);
      }
      if (newHere.has(key)) known.current.add(change.reported);
      known.seen.add(change.reported);
    }
  }
  return last;
}

/** A win is 1, a loss 0 and a level score 0.5. */
function winValue(own: number, other: number) {
  return own === other ? 0.5 : own > other ? 1 : 0;
}

/** Notes what the feed reports for a stored result. */
function noteChange(
  changes: ResultScoreChange[],
  row: GradeResultInsertInput,
  stored: { source: string; actual_value: unknown } | undefined,
) {
  const storedValue = Number(stored?.actual_value ?? Number.NaN);
  if (stored?.source !== row.source || !Number.isFinite(storedValue)) return;
  // Over and under name the same result.
  const noted = changes.find(
    (change) =>
      change.marketKey === row.marketKey &&
      change.participantId === row.participantId &&
      change.reported === row.actualValue,
  );
  if (noted) {
    // A row this poll meant to add may turn out to be stored already, with another value.
    if (storedValue !== row.actualValue) noted.stored = storedValue;
    return;
  }
  changes.push({
    marketKey: row.marketKey,
    participantId: row.participantId,
    stored: storedValue,
    reported: row.actualValue,
  });
}

function isValidScoredMarket(
  scoredMarket: SGOEventResult['scoredMarkets'][number],
  providerEventId: string,
  logger?: Pick<Console, 'warn' | 'info'>,
) {
  if (
    typeof scoredMarket.baseMarketKey !== 'string' ||
    scoredMarket.baseMarketKey.length === 0
  ) {
    logger?.warn?.(
      `[sgo-results-parser] skipping malformed scored market for event ${providerEventId}: invalid baseMarketKey; payload=${safeExcerpt(scoredMarket)}`,
    );
    return false;
  }
  if (!Number.isFinite(scoredMarket.score)) {
    logger?.warn?.(
      `[sgo-results-parser] skipping malformed scored market for event ${providerEventId}: invalid score; payload=${safeExcerpt(scoredMarket)}`,
    );
    return false;
  }
  if (
    scoredMarket.providerParticipantId !== null &&
    (typeof scoredMarket.providerParticipantId !== 'string' ||
      scoredMarket.providerParticipantId.length === 0)
  ) {
    logger?.warn?.(
      `[sgo-results-parser] skipping malformed scored market for event ${providerEventId}: invalid providerParticipantId; payload=${safeExcerpt(scoredMarket)}`,
    );
    return false;
  }
  // UTV2-1868: an unrecognised or absent side is not treated as "game-scoped".
  // Defaulting it to null is exactly the discard this repair exists to remove, so
  // the market is skipped and the malformed payload is named instead.
  if (
    scoredMarket.providerSide !== null &&
    scoredMarket.providerSide !== 'home' &&
    scoredMarket.providerSide !== 'away'
  ) {
    logger?.warn?.(
      `[sgo-results-parser] skipping malformed scored market for event ${providerEventId}: invalid providerSide; payload=${safeExcerpt(scoredMarket)}`,
    );
    return false;
  }
  return true;
}

function safeExcerpt(value: unknown) {
  try {
    const json = JSON.stringify(value);
    if (!json) {
      return 'null';
    }
    return json.length > 500 ? `${json.slice(0, 500)}...` : json;
  } catch {
    return '[unserializable payload]';
  }
}
