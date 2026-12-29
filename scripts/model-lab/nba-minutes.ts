import { fitLogistic } from './models.js';
import type { GameRecord } from './nba-games.js';

/**
 * How likely a player is to get far fewer minutes than usual, from finished
 * games and the schedule only. Those games go under far more often than priced,
 * but which ones they are is known only afterwards, so the chance is what counts.
 */
export interface ShortGame {
  /** Null until there are enough earlier games to learn from. */
  risk: number | null;
  /** What happened. For scoring only: it is never an input. */
  short: boolean;
}

/** Under this share of the player's own average counts as a short game. */
const SHORT_SHARE = 0.6;
const MIN_GAMES = 5;
const MIN_AVERAGE_SECONDS = 15 * 60;
const MIN_ROWS = 1_500;
const REFIT_SECONDS = 86_400;
const USUAL_RATE = 0.05;

interface PlayerPast { seconds: number[]; shorts: number; team: string | null; teamGames: number }
interface TeamPast { games: number; margins: number[] }

export function shortGameRisk(games: readonly GameRecord[], gapSeconds: number, learnUntil = Number.POSITIVE_INFINITY): Map<string, ShortGame> {
  const ordered = [...games].sort((a, b) => a.startsAt - b.startsAt || a.eventId.localeCompare(b.eventId));
  const players = new Map<string, PlayerPast>();
  const teams = new Map<string, TeamPast>();
  const lastStart = new Map<string, number>(); // the schedule is public, so this needs no finished game
  const rows: number[][] = [];
  const outcomes: number[] = [];
  const waiting: Array<{ game: GameRecord; rows: number[][]; outcomes: number[] }> = [];
  const made = new Map<string, ShortGame>();
  let fitted: { at: number; beta: number[] } | null = null;

  const learn = (done: (typeof waiting)[number]) => {
    const { game } = done;
    if (game.startsAt < learnUntil) {
      rows.push(...done.rows);
      outcomes.push(...done.outcomes);
    }
    const points = (team: string | null) => game.players.reduce((sum, line) => sum + (line.team === team ? line.stats['points'] ?? 0 : 0), 0);
    const margin = points(game.home) - points(game.away);
    for (const [team, value] of [[game.home, margin], [game.away, -margin]] as const) {
      if (team === null) continue;
      const past = teams.get(team) ?? { games: 0, margins: [] };
      past.games += 1;
      past.margins.push(value);
      teams.set(team, past);
    }
    for (const line of game.players) {
      const past = players.get(line.id) ?? { seconds: [], shorts: 0, team: null, teamGames: 0 };
      if (past.seconds.length >= MIN_GAMES && line.seconds < SHORT_SHARE * average(past.seconds)) past.shorts += 1;
      past.seconds.push(line.seconds);
      past.team = line.team;
      past.teamGames = line.team === null ? 0 : teams.get(line.team)?.games ?? 0;
      players.set(line.id, past);
    }
  };

  const strength = (team: string | null) => {
    const margins = (team === null ? undefined : teams.get(team))?.margins.slice(-20) ?? [];
    return margins.reduce((sum, value) => sum + value, 0) / (margins.length + 5);
  };

  for (const game of ordered) {
    while (waiting.length > 0 && waiting[0]!.game.startsAt + gapSeconds <= game.startsAt) learn(waiting.shift()!);
    const frozen = fitted !== null && game.startsAt >= learnUntil;
    if (rows.length >= MIN_ROWS && !frozen && (fitted === null || game.startsAt - fitted.at >= REFIT_SECONDS)) {
      fitted = { at: game.startsAt, beta: fitLogistic(rows, outcomes, [Math.log(USUAL_RATE / (1 - USUAL_RATE)), 0, 0, 0, 0, 0, 0, 0], 20) };
    }
    const mismatch = Math.abs(strength(game.home) - strength(game.away) + 2.5) / 10;
    const entry = { game, rows: [] as number[][], outcomes: [] as number[] };
    for (const line of game.players) {
      const past = players.get(line.id);
      if (!past || past.seconds.length < MIN_GAMES) continue;
      const usual = average(past.seconds);
      if (usual < MIN_AVERAGE_SECONDS) continue;
      const recent = past.seconds.slice(-15);
      const mean = average(recent);
      const previous = line.team === null ? undefined : lastStart.get(line.team);
      const missed = line.team !== null && line.team === past.team ? Math.max(0, (teams.get(line.team)?.games ?? 0) - past.teamGames) : 0;
      const row = [
        1,
        10 * ((past.shorts + 10 * USUAL_RATE) / (past.seconds.length + 10) - USUAL_RATE), // has done it before
        Math.sqrt(average(recent.map((value) => (value - mean) ** 2))) / usual, // minutes that move around
        Math.log1p(missed), // back after missed games
        Math.log(average(past.seconds.slice(-3)) / usual), // role shrinking or growing
        (usual - 1_800) / 600,
        mismatch, // starters sit when a game is decided early
        previous !== undefined && game.startsAt - previous < 30 * 3600 ? 1 : 0,
      ];
      const short = line.seconds < SHORT_SHARE * usual;
      entry.rows.push(row);
      entry.outcomes.push(short ? 1 : 0);
      const beta = fitted?.beta;
      made.set(`${game.eventId}|${line.id}`, {
        short,
        risk: beta ? 1 / (1 + Math.exp(-row.reduce((sum, x, i) => sum + x * beta[i]!, 0))) : null,
      });
    }
    waiting.push(entry);
    for (const team of [game.home, game.away]) if (team !== null) lastStart.set(team, game.startsAt);
  }
  return made;
}

const average = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0) / values.length;
