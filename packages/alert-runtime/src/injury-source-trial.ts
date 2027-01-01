/**
 * Measures an injury source against who actually played. Pure, and used only by
 * `scripts/injury-source-trial.ts`: it posts nothing and touches no database.
 */
import type { InjuryReading } from './balldontlie-injuries.js';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

export interface TrialGame {
  id: number;
  startsAt: string;
  teamIds: readonly number[];
}
/** One player who took part in one game. A player who did not play has no row. */
export interface TrialAppearance {
  gameId: number;
  teamId: number;
  playerId: number;
  /** Played enough to count towards being a regular. */
  regular: boolean;
  /** A hockey goalie. Two share the net, so sitting out is usually the coach's choice, not an injury. */
  goalie?: boolean;
}
export interface TrialRules {
  /** The status that counts is the last one this long before the start. */
  cutoffMinutes: number;
  /** A regular played in at least `minAppearances` of the team's last `recentGames` games. */
  recentGames: number;
  minAppearances: number;
  /** A game counts only when a reading exists this close to the cutoff. A longer gap also ends an unbroken "out". */
  maxReadingAgeMinutes: number;
  /**
   * For readings we take ourselves. A player already out when our readings began, less than this long before
   * the start, was known for at least that long and perhaps much longer, so the time is left out.
   */
  minWatchedLeadMinutes?: number;
}
export interface TrialResult {
  games: number;
  gamesWithoutReading: number;
  /** Regulars who did not play. */
  missed: number;
  missedListedOut: number;
  /** For each one listed out: minutes from the first moment of that unbroken "out" to the start. */
  leadMinutes: number[];
  /** Listed out, but our readings began too late to say for how long. */
  leadUnknown: number;
  /** Listed out at the cutoff, on a team in the game. */
  listedOut: number;
  listedOutButPlayed: number;
  /** Listed out in the day before the game, then no longer listed at the cutoff. */
  leftList: number;
  leftListAndPlayed: number;
  /** To check by hand. */
  notListed: Array<{ gameId: number; playerId: number; status: string }>;
  falseOut: Array<{ gameId: number; playerId: number }>;
  /** Regular goalies who did not play. Kept out of every number above except the false alarms. */
  goaliesMissed: number;
  goaliesMissedListedOut: number;
}

export function measureInjurySource(
  games: readonly TrialGame[],
  appearances: readonly TrialAppearance[],
  readings: readonly InjuryReading[],
  measureFrom: string,
  rules: TrialRules,
): TrialResult {
  const result: TrialResult = {
    games: 0, gamesWithoutReading: 0, missed: 0, missedListedOut: 0, leadMinutes: [], leadUnknown: 0, listedOut: 0, listedOutButPlayed: 0,
    leftList: 0, leftListAndPlayed: 0,
    notListed: [], falseOut: [], goaliesMissed: 0, goaliesMissedListedOut: 0,
  };
  const goalies = new Set(appearances.filter((row) => row.goalie).map((row) => row.playerId));
  const inOrder = [...games].sort((left, right) => Date.parse(left.startsAt) - Date.parse(right.startsAt));
  const times = readings.map((reading) => Date.parse(reading.observedAt));
  const played = new Map<number, TrialAppearance[]>();
  for (const row of appearances) played.set(row.gameId, [...(played.get(row.gameId) ?? []), row]);

  for (const [index, game] of inOrder.entries()) {
    const start = Date.parse(game.startsAt);
    // A game with no appearances was postponed or not collected. It proves nothing.
    if (start < Date.parse(measureFrom) || !played.has(game.id)) continue;
    const cutoff = start - rules.cutoffMinutes * MINUTE_MS;
    let at = -1;
    for (let next = 0; next < times.length && times[next]! <= cutoff; next += 1) at = next;
    if (at < 0 || cutoff - times[at]! > rules.maxReadingAgeMinutes * MINUTE_MS) {
      result.gamesWithoutReading += 1;
      continue;
    }
    result.games += 1;
    const listed = readings[at]!.players;
    const took = new Set(played.get(game.id)!.map((row) => row.playerId));
    for (const teamId of game.teamIds) {
      const recent = inOrder.slice(0, index).filter((other) => other.teamIds.includes(teamId) && played.has(other.id)).slice(-rules.recentGames);
      const counts = new Map<number, number>();
      for (const other of recent) {
        for (const row of played.get(other.id)!) if (row.teamId === teamId && row.regular) counts.set(row.playerId, (counts.get(row.playerId) ?? 0) + 1);
      }
      for (const playerId of new Set([...counts.keys(), ...played.get(game.id)!.filter((row) => row.teamId === teamId).map((row) => row.playerId)])) {
        const out = listed.get(playerId)?.status === 'out';
        if (out) {
          result.listedOut += 1;
          if (took.has(playerId)) {
            result.listedOutButPlayed += 1;
            result.falseOut.push({ gameId: game.id, playerId });
          }
        }
        const wasOut = (reading: InjuryReading, index: number) => index < at && start - times[index]! <= DAY_MS && reading.players.get(playerId)?.status === 'out';
        if (!listed.has(playerId) && readings.some(wasOut)) {
          result.leftList += 1;
          if (took.has(playerId)) result.leftListAndPlayed += 1;
        }
        if (took.has(playerId) || (counts.get(playerId) ?? 0) < rules.minAppearances) continue;
        if (goalies.has(playerId)) {
          result.goaliesMissed += 1;
          if (out) result.goaliesMissedListedOut += 1;
          continue;
        }
        result.missed += 1;
        if (!out) {
          result.notListed.push({ gameId: game.id, playerId, status: listed.get(playerId)?.statusText ?? 'not listed' });
          continue;
        }
        result.missedListedOut += 1;
        let first = at;
        // Across a longer gap nobody knows what the status was, so the warning starts after it.
        while (first > 0 && times[first]! - times[first - 1]! <= rules.maxReadingAgeMinutes * MINUTE_MS && readings[first - 1]!.players.get(playerId)?.status === 'out') first -= 1;
        const lead = Math.round((start - times[first]!) / MINUTE_MS);
        // Did we see the change, or was the player already out when this unbroken run of readings began?
        const sawChange = first > 0 && times[first]! - times[first - 1]! <= rules.maxReadingAgeMinutes * MINUTE_MS;
        if (!sawChange && lead < (rules.minWatchedLeadMinutes ?? 0)) result.leadUnknown += 1;
        else result.leadMinutes.push(lead);
      }
    }
  }
  return result;
}
