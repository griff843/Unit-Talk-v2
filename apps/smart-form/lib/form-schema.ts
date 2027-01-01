import { z } from 'zod';
import { breakdownProblem } from './breakdown';
import { goodDownToProblem } from './good-down-to';
import {
  BREAKDOWN_RISK_MAX,
  BREAKDOWN_WHY_MAX,
  isValidPickUnits,
  PICK_UNITS_MAX,
  PICK_UNITS_MIN,
  PICK_UNITS_RULE,
  PICK_UNITS_STEP,
} from '@unit-talk/contracts/submission';
import {
  getMarketTypeFamily,
  MARKET_TYPE_IDS,
  MARKET_TYPE_LABELS,
  type MarketTypeId,
} from './market-types';
export { MARKET_TYPE_IDS, MARKET_TYPE_LABELS };
export type { MarketTypeId };

/** A yes/no bet the form takes as over or under 0.5, the way sportsbooks also list it. */
export function isYesNoStat(statType: string | undefined): boolean {
  return /^(double-double|triple-double)$/iu.test(statType?.trim() ?? '');
}

/**
 * Operator numeric guardrails for the units field, declared once so the schema and every
 * control that edits the field derive their bounds from the same place. Before UTV2-1855 the
 * stepper buttons in BetForm carried their own literals and the increment one was 10, which let
 * the operator reach a value the schema below rejects.
 */
// The rule itself lives in @unit-talk/contracts, so the form, the API and Discord
// `/pick` cannot disagree about it. Never restate the numbers here.
export const UNITS_MIN = PICK_UNITS_MIN;
export const UNITS_MAX = PICK_UNITS_MAX;
export const UNITS_STEP = PICK_UNITS_STEP;
/** One-tap sizes. A preset the rule refuses is never offered. */
export const UNITS_PRESETS = [1, 1.5, 2, 3].filter(isValidPickUnits);

/** Snap to the nearest step and clamp into [UNITS_MIN, UNITS_MAX]. */
export function clampUnits(value: number): number {
  if (!Number.isFinite(value)) {
    return UNITS_MIN;
  }
  const snapped = Math.round(value / UNITS_STEP) * UNITS_STEP;
  return Math.min(UNITS_MAX, Math.max(UNITS_MIN, snapped));
}

const AMERICAN_ODDS_MESSAGE = 'American odds: integer, \xB1100 to \xB150000 (e.g. -110 or +150)';

function isAmericanOdds(value: number): boolean {
  return Math.abs(value) >= 100 && Math.abs(value) <= 50000;
}

/** A blank optional number stays blank. Plain coercion would read '' as 0. */
function blankToUndefined(value: unknown): unknown {
  return value === null || (typeof value === 'string' && value.trim() === '') ? undefined : value;
}

/** One leg of a parlay. The breakdown is for the whole ticket, so a leg is never asked for one. */
export const legSchema = z
  .object({
    sport: z.string().min(1, 'Sport is required'),
    marketType: z.enum(MARKET_TYPE_IDS, { required_error: 'Market type is required' }),
    eventName: z.string().min(1, 'Matchup / event is required'),
    awayParticipantName: z.string().optional(),
    homeParticipantName: z.string().optional(),
    // Player prop fields
    playerName: z.string().optional(),
    statType: z.string().optional(),
    direction: z.enum(['over', 'under']).optional(),
    line: z.coerce.number().optional(),
    // Non-prop team/side fields
    team: z.string().optional(),
    // Common — sportsbook is warn-only per operator submission contract
    sportsbook: z.string().optional(),
    odds: z.coerce
      .number({ invalid_type_error: 'Odds must be a number' })
      .int('Odds must be a whole number')
      .refine(isAmericanOdds, { message: AMERICAN_ODDS_MESSAGE }),
    // The worst number the capper would still take. Optional, and only ever set by the capper.
    goodDownToLine: z.preprocess(
      blankToUndefined,
      z.coerce
        .number({ invalid_type_error: 'Line must be a number' })
        .min(-999.5, 'Line must be between -999.5 and +999.5')
        .max(999.5, 'Line must be between -999.5 and +999.5')
        .optional(),
    ),
    goodDownToOdds: z.preprocess(
      blankToUndefined,
      z.coerce
        .number({ invalid_type_error: 'Odds must be a number' })
        .int('Odds must be a whole number')
        .refine(isAmericanOdds, { message: AMERICAN_ODDS_MESSAGE })
        .optional(),
    ),
    units: z.coerce
      .number({ invalid_type_error: 'Units must be a number' })
      .refine(isValidPickUnits, { message: `Units must be ${PICK_UNITS_RULE}` }),
    capperConviction: z.coerce
      .number({ invalid_type_error: 'Choose a conviction from 1 to 10' })
      .int('Conviction must be a whole number')
      .min(1, 'Conviction must be between 1 and 10')
      .max(10, 'Conviction must be between 1 and 10'),
    // capper identity is derived from the bearer token on the server (UTV2-658)
    capper: z.string().optional(),
    gameDate: z.string().min(1, 'Date is required'),
    // The capper's own words for members. Needed by size, see lib/breakdown.ts.
    breakdownWhy: z.string().max(BREAKDOWN_WHY_MAX, `Use at most ${BREAKDOWN_WHY_MAX} characters`).optional(),
    breakdownRisk: z.string().max(BREAKDOWN_RISK_MAX, `Use at most ${BREAKDOWN_RISK_MAX} characters`).optional(),
    // No default: a pick is official or Track Only because the capper said so.
    trackOnly: z.boolean({ required_error: 'Choose Official pick or Track Only' }),
  })
  .superRefine((data, ctx) => {
    const marketFamily = getMarketTypeFamily(data.marketType);

    if (marketFamily === 'player-prop') {
      if (!data.playerName?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Player name is required', path: ['playerName'] });
      } else if (isYesNoStat(data.statType) && data.line !== 0.5) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Use 0.5: over is Yes, under is No', path: ['line'] });
      }
      if (!data.statType?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Stat type is required', path: ['statType'] });
      }
      if (!data.direction) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Direction (over/under) is required', path: ['direction'] });
      }
      if (data.line === undefined || data.line === null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Line is required', path: ['line'] });
      } else if (Math.abs(data.line) > 999.5) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Line must be between -999.5 and +999.5', path: ['line'] });
      }
    }

    if (marketFamily === 'spread') {
      if (!data.team?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Team is required', path: ['team'] });
      }
      if (data.line === undefined || data.line === null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Line is required', path: ['line'] });
      } else if (Math.abs(data.line) > 999.5) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Line must be between -999.5 and +999.5', path: ['line'] });
      }
    }

    if (marketFamily === 'total') {
      if (!data.direction) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Direction (over/under) is required', path: ['direction'] });
      }
      if (data.line === undefined || data.line === null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Line is required', path: ['line'] });
      } else if (Math.abs(data.line) > 999.5) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Line must be between -999.5 and +999.5', path: ['line'] });
      }
    }

    if (marketFamily === 'team-total') {
      if (!data.team?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Team is required', path: ['team'] });
      }
      if (!data.direction) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Direction (over/under) is required', path: ['direction'] });
      }
      if (data.line === undefined || data.line === null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Line is required', path: ['line'] });
      } else if (Math.abs(data.line) > 999.5) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Line must be between -999.5 and +999.5', path: ['line'] });
      }
    }

    if (marketFamily === 'moneyline') {
      if (!data.team?.trim()) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Team is required', path: ['team'] });
      }
    }

    // Odds that already failed their own rule get that message only.
    const limitProblem = isAmericanOdds(data.goodDownToOdds ?? data.odds) ? goodDownToProblem(data) : null;
    if (limitProblem) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: limitProblem.message, path: [limitProblem.field] });
    }
  });

export const betFormSchema = legSchema.superRefine((data, ctx) => {
  const message = breakdownProblem(data);
  if (message) ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: ['breakdownWhy'] });
});

export type BetFormValues = z.infer<typeof betFormSchema>;
