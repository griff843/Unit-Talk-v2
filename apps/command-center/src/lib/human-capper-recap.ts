/**
 * One recap verdict for every operator surface.
 *
 * A settled human-capper pick has two outcomes, not one: the settlement record
 * was written, and members either were or were not told. `apps/api`'s
 * `settle-pick-controller.ts` computes the second deliberately —
 *
 * > the immediate per-pick recap is part of the human delivery transaction, so
 * > its outcome is reported rather than fire-and-forget — an operator who
 * > settles a delivered pick needs to know whether members were told.
 *
 * — and returns it as `humanCapperRecap`. Before UTV2-1939 this surface read
 * only `settlementRecordId` and rendered an unqualified "Settlement recorded."
 * Canary pick `816a84c7` settled 2026-09-18T06:31:21Z with its recap silently
 * suppressed, and the operator saw that same green panel.
 *
 * The recap does NOT go through the outbox — it posts by direct fetch — so the
 * worker's kill-switch check never sees it and the controller checks the switch
 * itself. A suppressed recap is therefore the *normal* outcome while
 * member-delivery activation remains reserved, which is exactly why it has to be
 * rendered as a distinct, non-green state rather than folded into success.
 */

/** The `humanCapperRecap` field as `settle-pick-controller.ts` returns it. */
export interface HumanCapperRecapResult {
  posted: boolean;
  reason?: string;
}

export type RecapVerdict =
  | { kind: 'not-applicable' }
  | { kind: 'posted'; headline: string }
  | { kind: 'suppressed' | 'unresolved'; headline: string; detail: string; reason: string };

/**
 * Known refusal reasons, explained in operator terms. An unknown reason is
 * passed through verbatim rather than flattened into a generic message — a
 * reason this map has not seen yet is still the most specific fact available.
 */
const REASON_DETAIL: Record<string, string> = {
  'kill-switch-engaged':
    'The official-picks kill switch is engaged, so no recap was posted and members were not told this pick settled. Releasing that switch is a reserved member-delivery decision.',
  'no-sent-delivery':
    'This pick has no confirmed delivery, so there is no audience to recap to. A pick that never reached members correctly gets no recap.',
};

export function describeRecapOutcome(
  recap: HumanCapperRecapResult | undefined | null,
  memberVisible = true,
): RecapVerdict {
  // Absent means the API did not treat this pick as a human-capper delivery at
  // all — a Track Only pick, or one carrying no server authorization. That is
  // not a suppressed recap and must not be reported as one.
  if (recap === undefined || recap === null) {
    return { kind: 'not-applicable' };
  }

  const audience = memberVisible ? 'members' : 'the private staff destination';

  if (recap.posted) {
    return { kind: 'posted', headline: `Recap posted — ${audience} ${memberVisible ? 'were' : 'was'} told.` };
  }

  const reason = recap.reason?.trim() ? recap.reason.trim() : 'unspecified';
  if (reason === 'recap_request_outcome_unknown') return {
    kind: 'unresolved', headline: 'Recap outcome unresolved',
    detail: `The request lost its confirmed outcome. Check Discord before retrying; ${audience} may already have received the recap.`, reason,
  };
  if (reason === 'sent_as_pick_notice') return {
    kind: 'unresolved', headline: 'Result message handled by the sender — not confirmed as posted yet',
    detail: `What ${audience} should be told is saved with this settlement, or with the earlier one it repeats. It is sent when its delivery switches are open. The pick's Settlement recap shows the outcome; do not post it by hand.`, reason,
  };
  if (reason === 'pick_notice_owner_unreadable') return {
    kind: 'unresolved', headline: 'Recap outcome unresolved',
    detail: `Whether a result message was saved could not be read, so nothing was posted directly. Check the pick's Settlement recap before posting by hand.`, reason,
  };
  return {
    kind: 'suppressed',
    headline: `Recap NOT posted — ${audience} ${memberVisible ? 'were' : 'was'} not told.`,
    detail: memberVisible
      ? REASON_DETAIL[reason] ?? `The API refused the recap with: ${reason}`
      : reason === 'kill-switch-engaged'
        ? 'The official-picks kill switch is engaged, so no recap was posted to the private staff destination. Releasing that switch is a reserved delivery decision.'
        : reason === 'no-sent-delivery'
          ? 'This pick has no confirmed delivery, so there is no audience to recap to. A pick that never reached the private staff destination correctly gets no recap.'
          : `The API refused the recap with: ${reason}`,
    reason,
  };
}

/**
 * Pre-settle prediction, mirroring the three conditions
 * `settle-pick-controller.ts` requires before it will post a recap. Stated
 * before the operator commits, so a suppressed recap is a known consequence
 * rather than a discovery.
 */
export interface RecapPredictionInput {
  isHumanCapperDelivery: boolean;
  officialPicksKilled: boolean | null;
  hasSentDelivery: boolean;
  /** The settlement saves its result message to be sent later. Null when that can't be read. */
  savesResultMessages: boolean | null;
}

export type RecapPrediction =
  | { willAttempt: false; kind: 'not-applicable'; summary: string }
  | { willAttempt: false; kind: 'blocked'; summary: string }
  | { willAttempt: false; kind: 'unknown'; summary: string }
  | { willAttempt: true; kind: 'will-attempt'; summary: string };

export function predictRecapDelivery(input: RecapPredictionInput): RecapPrediction {
  if (!input.isHumanCapperDelivery) {
    return {
      willAttempt: false,
      kind: 'not-applicable',
      summary: 'No recap applies — this pick carries no human-capper delivery authorization.',
    };
  }

  if (!input.hasSentDelivery) {
    return {
      willAttempt: false,
      kind: 'blocked',
      summary: 'No recap will post — this pick has no confirmed delivery to recap to.',
    };
  }

  if (input.savesResultMessages === null) {
    return {
      willAttempt: false,
      kind: 'unknown',
      summary: 'Recap outcome unknown — the result message setting could not be read.',
    };
  }

  if (input.savesResultMessages) {
    return {
      willAttempt: true,
      kind: 'will-attempt',
      summary: 'Settlement will save a result message. It is sent once its delivery switches are open, which can be after you settle. Check the recorded outcome to confirm publication.',
    };
  }

  // Fail closed on an unreadable switch. Claiming a recap will post when the
  // switch state is unknown is the one error that reads as a promise.
  if (input.officialPicksKilled === null) {
    return {
      willAttempt: false,
      kind: 'unknown',
      summary: 'Recap outcome unknown — the official-picks kill switch state could not be read.',
    };
  }

  if (input.officialPicksKilled) {
    return {
      willAttempt: false,
      kind: 'blocked',
      summary:
        'No recap will post — the official-picks kill switch is engaged. Settlement will still be recorded.',
    };
  }

  return {
    willAttempt: true,
    kind: 'will-attempt',
    summary: 'Settlement will attempt a recap while delivery controls remain open. Check the recorded outcome to confirm publication.',
  };
}
