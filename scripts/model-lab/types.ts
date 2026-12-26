/** One book's two-sided price on one line, as it stood at `at` (epoch seconds). */
export interface Quote {
  book: string;
  line: number;
  over: number | null;
  under: number | null;
  at: number;
}

/**
 * One player market in one game. `decision` is what could be seen when the bet
 * would have been made; `close` is the last pre-game price.
 */
export interface Observation {
  eventId: string;
  startsAt: number;
  decidedAt: number;
  participantId: string;
  market: string;
  decision: Quote[];
  close: Quote[];
  /** Null when no result was recorded, for example when the player did not play. */
  actual: number | null;
  /** Numbers worked out from earlier games only, for the line being priced. */
  featuresAtLine?: (line: number, exceptBook?: string) => Record<string, number>;
  /** Fair chance of the over at the close, on any line. Allows bets off the main line to be valued. */
  closeAtLine?: (line: number) => number | null;
}

/** A finished stat line used only as history. */
export interface PastResult {
  eventId: string;
  startsAt: number;
  participantId: string;
  market: string;
  value: number;
}

/** What a model is allowed to see. It has no result and no closing price. */
export interface ModelInput {
  eventId: string;
  startsAt: number;
  decidedAt: number;
  participantId: string;
  market: string;
  line: number;
  decision: Quote[];
  marketProbability: number;
  features?: Record<string, number>;
}

/** Settled earlier observation, offered to models that learn from outcomes. */
export interface SettledExample {
  input: ModelInput;
  /** Another model's earlier out-of-sample probability, when one was made. */
  priorPredictions: Record<string, number>;
  over: 0 | 1;
}

export interface LabModel {
  id: string;
  /** Returns the probability of the over (pushes excluded), or null to abstain. */
  predict(input: ModelInput, context: ModelContext): number | null;
}

export interface ModelContext {
  /** Results of games that had finished before the decision time. */
  playerHistory: (participantId: string, market: string) => readonly PastResult[];
  marketHistory: (market: string) => readonly PastResult[];
  /** Same, for this lab's own settled predictions. */
  settled: (market: string) => readonly SettledExample[];
  /** Predictions already made for this observation by models listed earlier. */
  current: Record<string, number>;
}
