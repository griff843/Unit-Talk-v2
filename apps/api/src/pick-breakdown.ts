import {
  BREAKDOWN_RISK_MAX,
  BREAKDOWN_UNITS,
  BREAKDOWN_WHY_MAX,
  BREAKDOWN_WHY_MIN,
  isHumanCapperDeliveryAuthorized,
  readPickBreakdown,
  type SubmissionPayload,
} from '@unit-talk/contracts';
import { ApiError } from './errors.js';

/**
 * Checks a pick's breakdown before anything is saved, and returns the submission with only the
 * breakdown's own trimmed text in it. An official pick of BREAKDOWN_UNITS or more is refused
 * without one. A Track Only pick is never posted, so it never needs one.
 */
export function withCheckedBreakdown(payload: SubmissionPayload): SubmissionPayload {
  const breakdown = readPickBreakdown(payload.metadata);
  const required =
    isHumanCapperDeliveryAuthorized(payload.metadata) && (payload.stakeUnits ?? 0) >= BREAKDOWN_UNITS;
  if (required && (breakdown?.why.length ?? 0) < BREAKDOWN_WHY_MIN) {
    throw new ApiError(
      422,
      'BREAKDOWN_REQUIRED',
      `An official pick of ${BREAKDOWN_UNITS} units or more needs a breakdown: say why you like it, in at least ${BREAKDOWN_WHY_MIN} characters. If the form has no box for it, reload the page.`,
    );
  }
  if (breakdown && (breakdown.why.length > BREAKDOWN_WHY_MAX || (breakdown.risk?.length ?? 0) > BREAKDOWN_RISK_MAX)) {
    throw new ApiError(
      422,
      'BREAKDOWN_TOO_LONG',
      `The breakdown is too long: at most ${BREAKDOWN_WHY_MAX} characters for why you like it and ${BREAKDOWN_RISK_MAX} for what would change your mind.`,
    );
  }
  if (payload.metadata?.['breakdown'] === undefined) return payload;
  const { breakdown: _unchecked, ...metadata } = payload.metadata;
  return { ...payload, metadata: breakdown ? { ...metadata, breakdown } : metadata };
}
