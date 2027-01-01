export const pickSources = [
  'smart-form',
  'feed',
  'system',
  'alert-agent',
  'model-driven',
  'api',
  'discord-bot',
  'system-pick-scanner',
  'board-construction',
] as const;

export type PickSource = (typeof pickSources)[number];

/**
 * The size of a pick a person submits: 1 to 5 units in half steps (owner
 * decision, 2026-12-16). Stated once, here; Smart Form, the API and Discord
 * `/pick` all read it. It applies to new submissions only. Saved picks keep
 * their own size, and system sources are sized separately.
 */
export const PICK_UNITS_MIN = 1;
export const PICK_UNITS_MAX = 5;
export const PICK_UNITS_STEP = 0.5;
export const PICK_UNITS_RULE = `between ${PICK_UNITS_MIN} and ${PICK_UNITS_MAX}, in steps of ${PICK_UNITS_STEP}`;

export function isValidPickUnits(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    value >= PICK_UNITS_MIN &&
    value <= PICK_UNITS_MAX &&
    Number.isInteger(value / PICK_UNITS_STEP)
  );
}

/**
 * From this size an official pick needs a written breakdown, and from BEST_BET_UNITS it is a
 * Best Bet (owner decision, 2027-01-01). Stated once, here: Smart Form asks for the breakdown,
 * the API refuses the pick without it and the Discord post shows it.
 */
export const BREAKDOWN_UNITS = 3;
export const BEST_BET_UNITS = 4;
export const BREAKDOWN_WHY_MIN = 20;
export const BREAKDOWN_WHY_MAX = 600;
export const BREAKDOWN_RISK_MAX = 300;

/** Saved as `metadata.breakdown`. Not `thesis`: grading reads a game's name out of that one. */
export interface PickBreakdown {
  why: string;
  /** What would change the capper's mind. */
  risk?: string;
}

/** The breakdown saved with a pick, trimmed, or null when there is none that members could read. */
export function readPickBreakdown(metadata: unknown): PickBreakdown | null {
  const saved = isRecord(metadata) ? metadata['breakdown'] : undefined;
  if (!isRecord(saved)) return null;
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const why = text(saved['why']);
  const risk = text(saved['risk']);
  return why ? { why, ...(risk ? { risk } : {}) } : null;
}

/** One leg of a parlay as submitted. It carries what a single pick would, except a stake. */
export interface SubmissionLeg {
  market: string;
  selection: string;
  line?: number | undefined;
  odds?: number | undefined;
  eventName?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
}

export interface SubmissionPayload {
  source: PickSource;
  submittedBy?: string | undefined;
  market: string;
  selection: string;
  line?: number | undefined;
  odds?: number | undefined;
  stakeUnits?: number | undefined;
  confidence?: number | undefined;
  eventName?: string | undefined;
  thesis?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
  /**
   * Present for a parlay only. `stakeUnits` is then for the whole ticket, and `odds` is
   * the sportsbook's combined price, or absent to work it out from the legs.
   */
  legs?: SubmissionLeg[] | undefined;
}

export interface ValidatedSubmission {
  id: string;
  receivedAt: string;
  payload: SubmissionPayload;
}

export interface SubmissionValidationResult {
  ok: boolean;
  errors: string[];
}

export type ParseSubmissionResult =
  | { ok: true; data: SubmissionPayload }
  | { ok: false; errors: string[] };

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export function parseSubmissionPayload(raw: unknown): ParseSubmissionResult {
  if (!isRecord(raw)) {
    return { ok: false, errors: ['payload must be a JSON object'] };
  }

  const errors: string[] = [];

  if (!pickSources.includes(raw['source'] as PickSource)) {
    errors.push(`source must be one of: ${pickSources.join(', ')}`);
  }

  if (typeof raw['market'] !== 'string' || !raw['market'].trim()) {
    errors.push('market is required and must be a non-empty string');
  }

  if (typeof raw['selection'] !== 'string' || !raw['selection'].trim()) {
    errors.push('selection is required and must be a non-empty string');
  }

  if (raw['submittedBy'] !== undefined && typeof raw['submittedBy'] !== 'string') {
    errors.push('submittedBy must be a string when provided');
  }

  if (raw['line'] !== undefined && typeof raw['line'] !== 'number') {
    errors.push('line must be a number when provided');
  }

  if (raw['odds'] !== undefined && typeof raw['odds'] !== 'number') {
    errors.push('odds must be a number when provided');
  }

  if (raw['stakeUnits'] !== undefined && typeof raw['stakeUnits'] !== 'number') {
    errors.push('stakeUnits must be a number when provided');
  }

  if (raw['confidence'] !== undefined) {
    if (typeof raw['confidence'] !== 'number') {
      errors.push('confidence must be a number when provided');
    } else if (raw['confidence'] < 0 || raw['confidence'] > 1) {
      errors.push('confidence must be between 0 and 1');
    }
  }

  if (raw['eventName'] !== undefined && typeof raw['eventName'] !== 'string') {
    errors.push('eventName must be a string when provided');
  }

  if (raw['thesis'] !== undefined && typeof raw['thesis'] !== 'string') {
    errors.push('thesis must be a string when provided');
  }

  if (raw['metadata'] !== undefined && !isRecord(raw['metadata'])) {
    errors.push('metadata must be a JSON object when provided');
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    data: {
      source: raw['source'] as PickSource,
      submittedBy: raw['submittedBy'] as string | undefined,
      market: raw['market'] as string,
      selection: raw['selection'] as string,
      line: raw['line'] as number | undefined,
      odds: raw['odds'] as number | undefined,
      stakeUnits: raw['stakeUnits'] as number | undefined,
      confidence: raw['confidence'] as number | undefined,
      eventName: raw['eventName'] as string | undefined,
      thesis: raw['thesis'] as string | undefined,
      metadata: raw['metadata'] as Record<string, unknown> | undefined,
    },
  };
}

export function validateSubmissionPayload(
  payload: SubmissionPayload,
): SubmissionValidationResult {
  const errors: string[] = [];

  if (!payload.source.trim()) {
    errors.push('source is required');
  }

  if (!payload.market.trim()) {
    errors.push('market is required');
  }

  if (!payload.selection.trim()) {
    errors.push('selection is required');
  }

  return {
    ok: errors.length === 0,
    errors,
  };
}
