/**
 * What the receipt is allowed to say about member delivery -- UTV2-1925.
 *
 * Before this module the receipt rendered "Track Only -- no member delivery"
 * from `submittedValues.trackOnly`, a CLIENT form value that defaults to `true`
 * (`form-schema.ts`). Nothing about that value is a fact about the server. A
 * server-authorized capper whose submission enters the approval-for-delivery
 * path was still shown "no member delivery", and a reader had no way to tell
 * the claim apart from a real one.
 *
 * The rule here is narrow and deliberate: **the receipt reports what the server
 * said happened, and nothing else.** It does not infer, it does not restate the
 * request back as an outcome, and where the server did not determine something
 * it says so rather than choosing the reassuring reading.
 *
 * The distinction that matters, and the reason this is not a wording change:
 *
 *   "no delivery was created"  is an OBSERVATION about this submission.
 *   "no member delivery"       is a CLAIM about a permanent containment property.
 *
 * The submission response carries `outboxEnqueued`, `lifecycleState`,
 * `promotionStatus` and `promotionTarget`, and -- from a current API build --
 * `deliveryPosture`, the server's own statement of what it decided:
 *
 *   `track-only`        the server persisted the pick as Track Only. The server
 *                       never widens a Track Only request, and a Track Only
 *                       pick is structurally undeliverable, so this -- and only
 *                       this -- earns the stronger sentence.
 *   `delivery-refused`  delivery was requested and a server control refused it;
 *                       `deliveryRefusedReason` says which.
 *   `delivered`         a delivery record was created (also `outboxEnqueued`).
 *
 * Without `deliveryPosture` (an older API build) the client cannot distinguish
 * "Track Only, structurally undeliverable" from "deliverable, but nothing was
 * enqueued this time", so the receipt makes the weaker, true statement and
 * this module refuses to manufacture the other.
 */

/** Exactly what the server determined, with no client inference folded in. */
export type DeliveryDisposition =
  | { kind: 'already-saved'; headline: string; detail: string }
  | { kind: 'queued'; target: string | null; headline: string; detail: string }
  | { kind: 'awaiting-approval'; headline: string; detail: string }
  | { kind: 'track-only'; headline: string; detail: string }
  | { kind: 'delivery-refused'; reason: string | null; headline: string; detail: string }
  | { kind: 'not-enqueued'; headline: string; detail: string }
  | { kind: 'undetermined'; headline: string; detail: string };

/**
 * The subset of the submission response this decision reads. Every field is
 * optional because an older API build may not send it, and "the server did not
 * say" must stay distinguishable from "the server said no".
 */
export interface DeliveryDispositionInput {
  outboxEnqueued?: unknown;
  lifecycleState?: unknown;
  promotionStatus?: unknown;
  promotionTarget?: unknown;
  deliveryPosture?: unknown;
  deliveryRefusedReason?: unknown;
  duplicate?: unknown;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null;
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * Map a submission response onto what the receipt may state.
 *
 * Order is load-bearing. `outboxEnqueued === true` is checked first because it
 * is the one unambiguous, positive delivery fact the server reports: a row was
 * created. `awaiting_approval` comes next because it is the state the
 * approval-for-delivery path actually lands in, and it is precisely the case
 * the old receipt misdescribed.
 */
export function resolveDeliveryDisposition(
  result: DeliveryDispositionInput | null | undefined,
): DeliveryDisposition {
  if (!result || typeof result !== 'object') {
    return {
      kind: 'undetermined',
      headline: 'Pick saved',
      detail: 'The server did not report a delivery outcome for this submission.',
    };
  }

  const enqueued = asBoolean(result.outboxEnqueued);
  const lifecycleState = asTrimmedString(result.lifecycleState);
  const target = asTrimmedString(result.promotionTarget);

  if (enqueued === true) {
    return {
      kind: 'queued',
      target,
      headline: 'Queued for delivery',
      detail: target
        ? `This pick is queued to post to members in ${target}.`
        : 'This pick is queued to post to members.',
    };
  }

  // The same pick was sent before. Nothing was saved this time, so nothing else here may sound
  // like a new pick.
  if (result.duplicate === true) {
    const earlier = asTrimmedString(result.deliveryPosture);
    return {
      kind: 'already-saved',
      headline: 'Already in',
      detail: earlier === 'track-only'
        ? 'You saved this same pick before, as Track Only. Nothing new was saved.'
        : earlier === 'delivered'
        ? 'You sent this same official pick before. Nothing new was saved or posted.'
        : earlier === 'delivery-refused'
        ? 'You saved this same pick before. Nothing new was saved, and it has not been posted to members.'
        : 'You saved this same pick before. Nothing new was saved.',
    };
  }

  // The server's own posture outranks every inference below it. It is read
  // only after `outboxEnqueued === true`, so a response that somehow claimed
  // both is reported by its positive fact, never by the reassuring one.
  const posture = asTrimmedString(result.deliveryPosture);

  if (posture === 'track-only') {
    return {
      kind: 'track-only',
      headline: 'Saved as Track Only',
      detail:
        'It is in your record and will never be posted to members.',
    };
  }

  if (posture === 'delivery-refused') {
    const reason = asTrimmedString(result.deliveryRefusedReason);
    return {
      kind: 'delivery-refused',
      reason,
      headline: 'Saved, delivery refused',
      detail: reason
        ? `You requested delivery and the server refused it (${reason}). No delivery record was created.`
        : 'You requested delivery and the server refused it. No delivery record was created.',
    };
  }

  if (lifecycleState === 'awaiting_approval') {
    return {
      kind: 'awaiting-approval',
      headline: 'Awaiting operator approval',
      detail:
        'Saved and held for review. No delivery record was created, and none can be until an operator approves it.',
    };
  }

  if (enqueued === false) {
    return {
      kind: 'not-enqueued',
      headline: 'Saved, not delivered',
      detail: 'The server created no delivery record for this submission.',
    };
  }

  return {
    kind: 'undetermined',
    headline: 'Pick saved',
    detail: 'The server did not report a delivery outcome for this submission.',
  };
}
