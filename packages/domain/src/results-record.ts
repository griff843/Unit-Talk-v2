/**
 * The public results record: every settled official pick members were shown, win or loss, at the
 * price we posted. Pure. The caller proves that each pick was delivered.
 */
export type ResultsRecordResult = 'win' | 'loss' | 'push' | 'void';

export interface ResultsRecordEntry {
  capper: string;
  /** The capper's permanent address: their name and a short mark. Never the internal id. */
  capperSlug: string;
  sport: string | null;
  eventName: string | null;
  eventStartsAt: string | null;
  market: string;
  selection: string;
  /** Line, odds and stake as they were posted. Null means they were not posted. */
  line: number | null;
  odds: number | null;
  stakeUnits: number | null;
  /** The price a parlay was paid at when a leg pushed or was void. Absent when nothing changed. */
  settledOdds?: number;
  postedAt: string;
  settledAt: string;
  result: ResultsRecordResult;
  /** True when this result replaced a different earlier one. */
  corrected: boolean;
  previousResult: ResultsRecordResult | null;
  /** True when the saved pick no longer matches the post. Its units are then not worked out. */
  changedAfterPosting: boolean;
}

export interface ResultsRecordRow extends ResultsRecordEntry {
  /** Null when they can't be known. The pick still counts as a win, loss or push. */
  profitLossUnits: number | null;
  riskedUnits: number | null;
}

export interface ResultsRecord {
  observedAt: string;
  rows: ResultsRecordRow[];
  /** Results the feed later contradicted, left out until a person settles them. */
  heldForReview: number;
  /** Posted picks whose game started over a day ago and that still have no result. */
  awaitingResult: number;
}

/**
 * Units risked and won or lost at the posted price, unrounded. Null when they can't be known.
 * RECAP_CONTRACT.md section 6: a push is risked, a void is not.
 */
export function resultsRecordUnits(
  entry: Pick<
    ResultsRecordEntry,
    'result' | 'stakeUnits' | 'odds' | 'settledOdds' | 'changedAfterPosting'
  >,
): { risked: number; net: number } | null {
  const { result, stakeUnits } = entry;
  const odds = entry.settledOdds ?? entry.odds;
  if (result === 'void') return { risked: 0, net: 0 };
  if (
    entry.changedAfterPosting ||
    stakeUnits === null ||
    !Number.isFinite(stakeUnits) ||
    stakeUnits <= 0 ||
    odds === null ||
    !Number.isFinite(odds) ||
    Math.abs(odds) < 100
  )
    return null;
  if (result === 'push') return { risked: stakeUnits, net: 0 };
  if (result === 'loss') return { risked: stakeUnits, net: -stakeUnits };
  return {
    risked: stakeUnits,
    net: stakeUnits * (odds > 0 ? odds / 100 : 100 / Math.abs(odds)),
  };
}
