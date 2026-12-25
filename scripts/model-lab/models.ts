import type { LabModel, SettledExample } from './types.js';

const clampProbability = (p: number) => Math.min(0.99, Math.max(0.01, p));
const logit = (p: number) => Math.log(clampProbability(p) / (1 - clampProbability(p)));
const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** The price itself. Every other model has to beat this one. */
export const marketModel: LabModel = {
  id: 'market',
  predict: (input) => input.marketProbability,
};

/** Negative binomial chance of beating the line, with a push on a whole line removed. */
export function overProbability(mean: number, variance: number, line: number): number | null {
  if (!(mean > 0) || !Number.isFinite(variance) || !Number.isFinite(line) || line < 0) return null;
  const overdispersed = variance > mean * 1.0001;
  const r = overdispersed ? (mean * mean) / (variance - mean) : Infinity;
  const q = overdispersed ? mean / (mean + r) : 0;
  let mass = overdispersed ? Math.exp(r * Math.log(1 - q)) : Math.exp(-mean);
  let atOrBelow = 0;
  let push = 0;
  for (let k = 0; k <= Math.floor(line); k += 1) {
    if (k > 0) mass *= overdispersed ? ((k - 1 + r) / k) * q : mean / k;
    if (k === line) push = mass;
    else atOrBelow += mass;
  }
  const decided = 1 - push;
  return decided <= 0 ? null : clampProbability((decided - atOrBelow) / decided);
}

export interface PlayerRateOptions {
  halfLifeGames: number;
  minMarketResults: number;
  minPlayerGames: number;
}

/**
 * Player's own recent results, pulled toward the average player in the market.
 * The pull is estimated from the spread between players, never from prices.
 */
export function createPlayerRateModel(options: PlayerRateOptions = {
  halfLifeGames: 15,
  minMarketResults: 300,
  minPlayerGames: 3,
}): LabModel {
  // A slate shares one finished-games list, so its totals are worked out once.
  const cache = new WeakMap<readonly unknown[], ReturnType<typeof summarize>>();
  function summarize(rows: readonly { participantId: string; value: number }[]) {
    const players = new Map<string, number[]>();
    for (const row of rows) players.set(row.participantId, [...(players.get(row.participantId) ?? []), row.value]);
    const repeated = [...players.values()].filter((values) => values.length >= 2);
    const mean = rows.reduce((sum, row) => sum + row.value, 0) / rows.length;
    let within = 0;
    let degrees = 0;
    for (const values of repeated) {
      const average = values.reduce((sum, v) => sum + v, 0) / values.length;
      within += values.reduce((sum, v) => sum + (v - average) ** 2, 0);
      degrees += values.length - 1;
    }
    const withinVariance = degrees > 0 ? within / degrees : mean;
    const total = rows.reduce((sum, row) => sum + (row.value - mean) ** 2, 0) / Math.max(1, rows.length - 1);
    return { mean, withinVariance, betweenVariance: Math.max(total - withinVariance, withinVariance * 0.01) };
  }
  return {
    id: 'player-rate',
    predict(input, context) {
      const market = context.marketHistory(input.market);
      const player = context.playerHistory(input.participantId, input.market);
      if (market.length < options.minMarketResults || player.length < options.minPlayerGames) return null;
      let stats = cache.get(market);
      if (!stats) {
        stats = summarize(market);
        cache.set(market, stats);
      }
      let weight = 0;
      let weighted = 0;
      const newestFirst = [...player].sort((a, b) => b.startsAt - a.startsAt);
      newestFirst.forEach((row, index) => {
        const w = 0.5 ** (index / options.halfLifeGames);
        weight += w;
        weighted += w * row.value;
      });
      const pull = stats.withinVariance / stats.betweenVariance;
      const mean = (weighted + pull * stats.mean) / (weight + pull);
      const estimateVariance = stats.withinVariance / (weight + pull);
      const dispersion = stats.mean > 0 ? stats.withinVariance / stats.mean : 1;
      return overProbability(mean, mean * Math.max(1, dispersion) + estimateVariance, input.line);
    },
  };
}

/** Logistic fit by Newton steps, held near `prior` so a small sample cannot run away. */
export function fitLogistic(rows: readonly number[][], outcomes: readonly number[], prior: readonly number[], ridge: number): number[] {
  const beta = [...prior];
  const size = prior.length;
  for (let step = 0; step < 25; step += 1) {
    const gradient = beta.map((b, i) => -ridge * (b - (prior[i] ?? 0)));
    const hessian = beta.map((_, i) => beta.map((__, j) => (i === j ? ridge : 0)));
    rows.forEach((row, n) => {
      const p = sigmoid(row.reduce((sum, x, i) => sum + x * (beta[i] ?? 0), 0));
      for (let i = 0; i < size; i += 1) {
        gradient[i]! += (row[i] ?? 0) * ((outcomes[n] ?? 0) - p);
        for (let j = 0; j < size; j += 1) hessian[i]![j]! += (row[i] ?? 0) * (row[j] ?? 0) * p * (1 - p);
      }
    });
    const delta = solve(hessian, gradient);
    delta.forEach((d, i) => { beta[i]! += d; });
    if (Math.max(...delta.map(Math.abs)) < 1e-8) break;
  }
  return beta;
}

function solve(matrix: number[][], vector: number[]): number[] {
  const a = matrix.map((row, i) => [...row, vector[i] ?? 0]);
  const n = a.length;
  for (let column = 0; column < n; column += 1) {
    let pivot = column;
    for (let row = column + 1; row < n; row += 1) {
      if (Math.abs(a[row]![column]!) > Math.abs(a[pivot]![column]!)) pivot = row;
    }
    [a[column], a[pivot]] = [a[pivot]!, a[column]!];
    for (let row = 0; row < n; row += 1) {
      if (row === column) continue;
      const factor = a[row]![column]! / a[column]![column]!;
      for (let k = column; k <= n; k += 1) a[row]![k]! -= factor * a[column]![k]!;
    }
  }
  return a.map((row, i) => row[n]! / row[i]!);
}

/**
 * Starts as the market price and moves only as far as earlier settled results
 * justify. With a second model it also learns how much weight that one earns.
 * Games that start at or after `learnUntil` (epoch seconds) are never learned from.
 */
export function createMarketAdjustedModel(id: string, withModel: string | null, minExamples = 300, learnUntil = Number.POSITIVE_INFINITY): LabModel {
  const cache = new WeakMap<readonly SettledExample[], number[] | null>();
  const features = (market: number, other: number | undefined): number[] | null => {
    if (withModel === null) return [1, logit(market)];
    return other === undefined ? null : [1, logit(market), logit(other)];
  };
  return {
    id,
    predict(input, context) {
      const settled = context.settled(input.market);
      let beta = cache.get(settled);
      if (beta === undefined) {
        const rows: number[][] = [];
        const outcomes: number[] = [];
        for (const example of settled) {
          if (example.input.startsAt >= learnUntil) continue;
          const row = features(example.input.marketProbability, withModel === null ? undefined : example.priorPredictions[withModel]);
          if (row === null) continue;
          rows.push(row);
          outcomes.push(example.over);
        }
        beta = rows.length < minExamples ? null
          : fitLogistic(rows, outcomes, withModel === null ? [0, 1] : [0, 1, 0], 10);
        cache.set(settled, beta);
      }
      if (beta === null) return null;
      const row = features(input.marketProbability, withModel === null ? undefined : context.current[withModel]);
      if (row === null) return null;
      const fitted = beta;
      return clampProbability(sigmoid(row.reduce((sum, x, i) => sum + x * fitted[i]!, 0)));
    },
  };
}
