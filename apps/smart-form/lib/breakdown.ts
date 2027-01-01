import {
  BREAKDOWN_UNITS,
  BREAKDOWN_WHY_MIN,
  readPickBreakdown,
  type PickBreakdown,
} from '@unit-talk/contracts/submission';

export interface BreakdownInput {
  units?: number | undefined;
  trackOnly?: boolean | undefined;
  breakdownWhy?: string | undefined;
  breakdownRisk?: string | undefined;
}

/** Only a pick that posts needs one. The API holds the same rule. */
export function needsBreakdown({ units, trackOnly }: BreakdownInput): boolean {
  return trackOnly === false && (units ?? 0) >= BREAKDOWN_UNITS;
}

/** Why the pick or parlay can't be sent yet, or null. */
export function breakdownProblem(pick: BreakdownInput): string | null {
  if (!needsBreakdown(pick) || (pick.breakdownWhy?.trim().length ?? 0) >= BREAKDOWN_WHY_MIN) return null;
  return pick.breakdownWhy?.trim()
    ? `Say a little more: at least ${BREAKDOWN_WHY_MIN} characters.`
    : `Official picks of ${BREAKDOWN_UNITS} units or more need a breakdown.`;
}

/** What is saved with the pick. Without a reason there is no breakdown. */
export function resolveBreakdown(pick: BreakdownInput): PickBreakdown | null {
  return readPickBreakdown({ breakdown: { why: pick.breakdownWhy, risk: pick.breakdownRisk } });
}
