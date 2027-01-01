import { readPickBreakdown, type PickBreakdown } from '@unit-talk/contracts/submission';

/** What is saved with the pick. A breakdown is always optional, and without a reason there is none. */
export function resolveBreakdown(pick: {
  breakdownWhy?: string | undefined;
  breakdownRisk?: string | undefined;
}): PickBreakdown | null {
  return readPickBreakdown({ breakdown: { why: pick.breakdownWhy, risk: pick.breakdownRisk } });
}
