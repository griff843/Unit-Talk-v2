import {
  BREAKDOWN_RISK_MAX,
  BREAKDOWN_WHY_MAX,
  readPickBreakdown,
  type SubmissionPayload,
} from '@unit-talk/contracts';
import { ApiError } from './errors.js';

/**
 * Checks a pick's breakdown before anything is saved, and returns the submission with only the
 * breakdown's own trimmed text in it. A pick without one is always accepted.
 */
export function withCheckedBreakdown(payload: SubmissionPayload): SubmissionPayload {
  const breakdown = readPickBreakdown(payload.metadata);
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
