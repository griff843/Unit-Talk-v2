import {
  computeBrierScore,
  computeECE,
  computeLogLoss,
  computeReliabilityBuckets,
} from '../../packages/domain/src/probability/calibration.js';
import { CONSENSUS_BOOK, decimalOdds, fairLine, hasLineMismatch } from './quotes.js';
import type { LabModel, ModelContext, ModelInput, Observation, PastResult, Quote, SettledExample } from './types.js';

export interface LabOptions {
  /** A game counts as finished, and its result as known, this long after its start. */
  resultDelaySeconds: number;
  /** Bet when the model's expected return at the best available price reaches this. */
  minExpectedReturn: number;
  minBooks: number;
  bootstrapRuns: number;
  /** Leave out markets where one book looks like it was stored on the wrong line. */
  dropLineMismatches: boolean;
  /** Games before this (epoch seconds) are learned from but not scored. */
  scoreFrom?: number;
  /** Also bet books that sit on another line. The model prices each book without that book's own price. */
  betEveryLine?: boolean;
}

export const DEFAULT_OPTIONS: LabOptions = {
  resultDelaySeconds: 6 * 3600,
  minExpectedReturn: 0.03,
  minBooks: 3,
  bootstrapRuns: 2000,
  dropLineMismatches: true,
};

export interface Interval { value: number; low: number; high: number }

export interface ModelReport {
  model: string;
  market: string;
  predictions: number;
  games: number;
  brier: number;
  logLoss: number;
  /** Average gap between predicted and actual rates, in probability. */
  calibrationError: number;
  meanPredicted: number;
  actualRate: number;
  /** Closing-price log loss minus the model's, same rows. Above zero means the model beat the close. */
  gainOverClose: Interval | null;
  gainOverDecisionPrice: Interval;
  bets: number;
  roi: Interval | null;
  /** Expected return of the taken price at the closing no-vig probability. */
  closingValue: Interval | null;
  closingValueCoverage: number;
  /** The same rule at the middle price on the main line, so it does not need the best of many books. */
  typical: { bets: number; roi: Interval | null };
  verdict: 'UNPROVEN';
  reasons: string[];
}

export interface LabReport {
  observations: number;
  games: number;
  from: string | null;
  to: string | null;
  excluded: Record<string, number>;
  models: ModelReport[];
  /** The same bets split by book, side and line, to show where a return comes from. */
  betGroups: BetGroup[];
}

export interface BetGroup {
  model: string;
  by: 'book' | 'side' | 'line' | 'month';
  value: string;
  bets: number;
  roi: Interval;
}

interface Scored {
  model: string;
  market: string;
  eventId: string;
  p: number;
  decision: number;
  close: number | null;
  /** Null when the result landed exactly on the main line: bets still count, predictions do not. */
  over: 0 | 1 | null;
  month: string;
  bet: { profit: number; closingValue: number | null; book: string; side: 'over' | 'under'; mainLine: boolean } | null;
  typicalProfit: number | null;
}

export function runLab(
  observations: readonly Observation[],
  results: readonly PastResult[],
  models: readonly LabModel[],
  options: LabOptions = DEFAULT_OPTIONS,
): LabReport {
  const scoreFrom = options.scoreFrom ?? Number.NEGATIVE_INFINITY;
  const excluded: Record<string, number> = {};
  const exclude = (source: Observation, reason: string) => {
    if (source.startsAt >= scoreFrom) excluded[reason] = (excluded[reason] ?? 0) + 1;
  };
  const usable: Array<{ input: ModelInput; source: Observation; actual: number }> = [];
  for (const source of observations) {
    if (source.decidedAt >= source.startsAt) throw new Error(`${source.eventId}: decision is not before the start`);
    if (source.decision.some((quote) => quote.at > source.decidedAt)) {
      throw new Error(`${source.eventId}: a decision price is newer than the decision`);
    }
    if (source.close.some((quote) => quote.at > source.startsAt)) {
      throw new Error(`${source.eventId}: a closing price is newer than the start`);
    }
    const fair = fairLine(source.decision);
    if (fair === null || fair.books < options.minBooks) { exclude(source, 'too few two-sided books'); continue; }
    if (options.dropLineMismatches && hasLineMismatch(source.decision)) { exclude(source, 'book price looks stored on the wrong line'); continue; }
    if (source.actual === null) { exclude(source, 'no result recorded'); continue; }
    if (source.actual === fair.line) {
      exclude(source, 'push');
      // Bets on other lines are still won or lost, so dropping them would pick bets by their result.
      if (!options.betEveryLine) continue;
    }
    usable.push({
      source,
      actual: source.actual,
      input: {
        eventId: source.eventId,
        startsAt: source.startsAt,
        decidedAt: source.decidedAt,
        participantId: source.participantId,
        market: source.market,
        line: fair.line,
        decision: source.decision,
        marketProbability: fair.over,
        ...(source.featuresAtLine ? { features: source.featuresAtLine(fair.line) } : {}),
      },
    });
  }
  usable.sort((a, b) => a.input.decidedAt - b.input.decidedAt || a.input.eventId.localeCompare(b.input.eventId));

  const history = [...results].sort((a, b) => a.startsAt - b.startsAt);
  const pending: SettledExample[] = [];
  const scored: Scored[] = [];
  let known = 0;
  let marketHistory = new Map<string, PastResult[]>();
  let playerHistory = new Map<string, PastResult[]>();
  let settledByMarket = new Map<string, SettledExample[]>();
  let clock = Number.NEGATIVE_INFINITY;

  for (const row of usable) {
    const { input } = row;
    if (input.decidedAt !== clock) {
      clock = input.decidedAt;
      const finished = (startsAt: number) => startsAt + options.resultDelaySeconds <= clock;
      if (known < history.length && finished(history[known]!.startsAt)) {
        // New arrays, not appends: models cache fits by array identity.
        marketHistory = new Map(marketHistory);
        playerHistory = new Map(playerHistory);
        const touchedMarkets = new Set<string>();
        while (known < history.length && finished(history[known]!.startsAt)) {
          const past = history[known]!;
          if (!touchedMarkets.has(past.market)) {
            marketHistory.set(past.market, [...(marketHistory.get(past.market) ?? [])]);
            touchedMarkets.add(past.market);
          }
          marketHistory.get(past.market)!.push(past);
          const key = `${past.participantId}|${past.market}`;
          playerHistory.set(key, [...(playerHistory.get(key) ?? []), past]);
          known += 1;
        }
      }
      const ready = pending.filter((example) => finished(example.input.startsAt));
      if (ready.length > 0) {
        settledByMarket = new Map(settledByMarket);
        for (const example of ready) {
          settledByMarket.set(example.input.market, [...(settledByMarket.get(example.input.market) ?? []), example]);
          pending.splice(pending.indexOf(example), 1);
        }
      }
    }
    const current: Record<string, number> = {};
    const empty: never[] = [];
    const context = {
      playerHistory: (id: string, market: string) => playerHistory.get(`${id}|${market}`) ?? empty,
      marketHistory: (market: string) => marketHistory.get(market) ?? empty,
      settled: (market: string) => settledByMarket.get(market) ?? empty,
      current,
    };
    const over = row.actual === input.line ? null : row.actual > input.line ? 1 : 0;
    const closing = fairLine(row.source.close);
    const close = closing !== null && closing.line === input.line && closing.books >= options.minBooks ? closing.over : null;
    predictAll(models, input, context);
    const candidates = options.betEveryLine && input.startsAt >= scoreFrom ? priceEveryLine(row.source, input, models, context) : [];
    for (const model of models) {
      const p = current[model.id];
      if (p === undefined || input.startsAt < scoreFrom) continue;
      scored.push({
        model: model.id, market: input.market, eventId: input.eventId, p,
        decision: input.marketProbability, close, over,
        month: new Date(input.startsAt * 1000).toISOString().slice(0, 7),
        bet: options.betEveryLine
          ? placeBetOnAnyLine(row.source, input, candidates, model.id, row.actual, options)
          : over === null ? null : placeBet(input, p, over, close, options),
        typicalProfit: typicalBet(input, p, over, options),
      });
    }
    if (over !== null) pending.push({ input, priorPredictions: { ...current }, over });
  }

  const inPeriod = usable.filter((row) => row.input.startsAt >= scoreFrom && row.actual !== row.input.line);
  const starts = inPeriod.map((row) => row.input.startsAt);
  const reports: ModelReport[] = [];
  for (const model of models) {
    const own = scored.filter((row) => row.model === model.id);
    const markets = [...new Set(own.filter((row) => row.over !== null).map((row) => row.market))].sort();
    for (const market of markets) reports.push(report(model.id, market, own.filter((row) => row.market === market), options));
    if (markets.length > 1) reports.push(report(model.id, 'all', own, options));
  }
  return {
    observations: inPeriod.length,
    games: new Set(inPeriod.map((row) => row.input.eventId)).size,
    from: starts.length ? new Date(Math.min(...starts) * 1000).toISOString() : null,
    to: starts.length ? new Date(Math.max(...starts) * 1000).toISOString() : null,
    excluded,
    models: reports,
    betGroups: models.flatMap((model) => groupBets(model.id, scored.filter((row) => row.model === model.id && row.bet !== null), options)),
  };
}

/** Runs the models in order, so one that builds on another sees that one's answer for this same line. */
function predictAll(models: readonly LabModel[], input: ModelInput, context: ModelContext): void {
  for (const model of models) {
    const p = model.predict(input, context);
    if (p === null) continue;
    if (!(p > 0 && p < 1)) throw new Error(`${model.id} returned ${p}, not a probability`);
    context.current[model.id] = p;
  }
}

interface Candidate { quote: Quote; predictions: Record<string, number> }

/** Every model's answer for each book's own line, leaving that book's price out. */
function priceEveryLine(source: Observation, input: ModelInput, models: readonly LabModel[], context: ModelContext): Candidate[] {
  return input.decision.flatMap((quote) => {
    if (quote.book === CONSENSUS_BOOK) return [];
    const features = source.featuresAtLine?.(quote.line, quote.book);
    if (!features || features['price'] === undefined) return [];
    const predictions: Record<string, number> = {};
    predictAll(models, { ...input, line: quote.line, marketProbability: features['price'], features }, { ...context, current: predictions });
    return [{ quote, predictions }];
  });
}

function groupBets(model: string, bets: Scored[], options: LabOptions): BetGroup[] {
  const splits: Record<BetGroup['by'], (row: Scored) => string> = {
    book: (row) => row.bet!.book,
    side: (row) => row.bet!.side,
    line: (row) => (row.bet!.mainLine ? 'main line' : 'another line'),
    month: (row) => row.month,
  };
  return (Object.keys(splits) as BetGroup['by'][]).flatMap((by) =>
    [...new Set(bets.map(splits[by]))].sort().map((value) => {
      const rows = bets.filter((row) => splits[by](row) === value);
      return { model, by, value, bets: rows.length, roi: gameInterval(rows, (row) => row.bet!.profit, options.bootstrapRuns) };
    }));
}

/** Profit of betting at the median price on the main line, or null when that price is not good enough. */
function typicalBet(input: ModelInput, p: number, over: 0 | 1 | null, options: LabOptions): number | null {
  for (const side of ['over', 'under'] as const) {
    const prices = input.decision
      .flatMap((quote) => (quote.book === CONSENSUS_BOOK || quote.line !== input.line || quote[side] === null ? [] : [decimalOdds(quote[side])]))
      .sort((a, b) => a - b);
    const decimal = prices[Math.floor((prices.length - 1) / 2)];
    if (decimal === undefined || (side === 'over' ? p : 1 - p) * decimal - 1 < options.minExpectedReturn) continue;
    return over === null ? 0 : (side === 'over') === (over === 1) ? decimal - 1 : -1;
  }
  return null;
}

function placeBet(input: ModelInput, p: number, over: 0 | 1, close: number | null, options: LabOptions): Scored['bet'] {
  let best: { expected: number; win: boolean; decimal: number; closeP: number | null; book: string; side: 'over' | 'under' } | null = null;
  for (const quote of input.decision) {
    if (quote.book === CONSENSUS_BOOK || quote.line !== input.line) continue;
    for (const side of ['over', 'under'] as const) {
      const price = quote[side];
      if (price === null) continue;
      const decimal = decimalOdds(price);
      const expected = (side === 'over' ? p : 1 - p) * decimal - 1;
      if (expected < options.minExpectedReturn || (best !== null && expected <= best.expected)) continue;
      best = {
        expected, decimal, side, book: quote.book,
        win: (side === 'over') === (over === 1),
        closeP: close === null ? null : side === 'over' ? close : 1 - close,
      };
    }
  }
  if (best === null) return null;
  return {
    profit: best.win ? best.decimal - 1 : -1,
    closingValue: best.closeP === null ? null : best.closeP * best.decimal - 1,
    book: best.book, side: best.side, mainLine: true,
  };
}

function placeBetOnAnyLine(source: Observation, input: ModelInput, candidates: readonly Candidate[], model: string, actual: number, options: LabOptions): Scored['bet'] {
  let best: { expected: number; quote: Quote; side: 'over' | 'under'; decimal: number } | null = null;
  for (const { quote, predictions } of candidates) {
    const p = predictions[model];
    if (p === undefined) continue;
    for (const side of ['over', 'under'] as const) {
      const price = quote[side];
      if (price === null) continue;
      const decimal = decimalOdds(price);
      const expected = (side === 'over' ? p : 1 - p) * decimal - 1;
      if (expected >= options.minExpectedReturn && (best === null || expected > best.expected)) best = { expected, quote, side, decimal };
    }
  }
  if (best === null) return null;
  const { quote, side, decimal } = best;
  const close = source.closeAtLine?.(quote.line) ?? null;
  // On a whole line an exact hit returns the stake.
  const profit = actual === quote.line ? 0 : (side === 'over') === actual > quote.line ? decimal - 1 : -1;
  return {
    profit, side, book: quote.book, mainLine: quote.line === input.line,
    closingValue: close === null ? null : (side === 'over' ? close : 1 - close) * decimal - 1,
  };
}

const loss = (p: number, over: 0 | 1) => -Math.log(over === 1 ? p : 1 - p);

function report(model: string, market: string, all: Scored[], options: LabOptions): ModelReport {
  const rows = all.flatMap((row) => (row.over === null ? [] : [{ ...row, over: row.over }]));
  const outcomes = rows.map((row) => ({ pFinal: row.p, outcome: row.over }));
  const withClose = rows.filter((row) => row.close !== null);
  const bets = all.filter((row) => row.bet !== null);
  const valued = bets.filter((row) => row.bet!.closingValue !== null);
  const interval = <T extends Scored>(data: T[], value: (row: T) => number) => gameInterval(data, value, options.bootstrapRuns);
  const typical = all.filter((row) => row.typicalProfit !== null);
  const reasons: string[] = [];
  // Out-of-sample minimums from MODEL_EDGE_ACCEPTANCE_STANDARD.md.
  if (bets.length < 100) reasons.push(`${bets.length} out-of-sample bets, 100 needed`);
  if (bets.length > 0 && valued.length / bets.length < 0.8) reasons.push('closing price missing for more than 20% of bets');
  reasons.push('no 30-day gap between fitting and testing');
  reasons.push('this lab does not certify a model');
  return {
    model, market,
    predictions: rows.length,
    games: new Set(rows.map((row) => row.eventId)).size,
    brier: computeBrierScore(outcomes),
    logLoss: computeLogLoss(outcomes),
    calibrationError: computeECE(computeReliabilityBuckets(outcomes), outcomes.length),
    meanPredicted: rows.reduce((sum, row) => sum + row.p, 0) / rows.length,
    actualRate: rows.reduce((sum, row) => sum + row.over, 0) / rows.length,
    gainOverClose: withClose.length ? interval(withClose, (row) => loss(row.close!, row.over) - loss(row.p, row.over)) : null,
    gainOverDecisionPrice: interval(rows, (row) => loss(row.decision, row.over) - loss(row.p, row.over)),
    bets: bets.length,
    roi: bets.length ? interval(bets, (row) => row.bet!.profit) : null,
    closingValue: valued.length ? interval(valued, (row) => row.bet!.closingValue!) : null,
    closingValueCoverage: bets.length ? valued.length / bets.length : 0,
    typical: { bets: typical.length, roi: typical.length ? interval(typical, (row) => row.typicalProfit!) : null },
    verdict: 'UNPROVEN',
    reasons,
  };
}

/** 95% range that resamples whole games, because players in one game move together. */
export function gameInterval<T extends { eventId: string }>(rows: readonly T[], value: (row: T) => number, runs: number): Interval {
  const games = new Map<string, { sum: number; count: number }>();
  for (const row of rows) {
    const game = games.get(row.eventId) ?? { sum: 0, count: 0 };
    game.sum += value(row);
    game.count += 1;
    games.set(row.eventId, game);
  }
  const list = [...games.values()];
  const mean = (sample: typeof list) => sample.reduce((s, g) => s + g.sum, 0) / sample.reduce((s, g) => s + g.count, 0);
  let seed = 20261225;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  const draws = Array.from({ length: runs }, () => mean(list.map(() => list[Math.floor(random() * list.length)]!))).sort((a, b) => a - b);
  return { value: mean(list), low: draws[Math.floor(runs * 0.025)]!, high: draws[Math.min(runs - 1, Math.floor(runs * 0.975))]! };
}
