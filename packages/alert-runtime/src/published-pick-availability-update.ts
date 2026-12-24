/**
 * WORK-2026122401: plan one injury or lineup update per published pick, addressed to
 * the pick's own pinned destination, the same destination its pick message went to.
 * With the switch off (the default) this only plans: nothing is posted or enqueued, and
 * no sender is ever called.
 *
 * The existing `runInjuryNotificationPass` posts every change to one shared injuries
 * channel, whoever's pick it is. A private capper's pick must not have its update posted
 * anywhere else, so this planner reads the destination from the pick's own delivered row
 * and never from the environment.
 *
 * Inputs are published picks (the pick, its delivered outbox row, and the participant ids
 * the pick depends on, resolved by the caller) and availability changes. This order adds
 * no caller that posts and no data source.
 */
import { isPublishedPickUpdatesLive, readPublishedPickDestination } from '@unit-talk/domain';

import { evaluateStalenessGuard } from './injury-staleness-guard.js';
import type { InjuryChange, InjuryStatus } from './injury-types.js';

export type LineupStatus = 'starting' | 'bench' | 'inactive' | 'unknown';

/** A lineup change for one player, from whatever lineup source a later order adds. */
export interface LineupChange {
  participantId: string;
  playerName: string;
  previousStatus: LineupStatus | null;
  currentStatus: LineupStatus;
  reportedAt: string;
}

export type AvailabilityChange =
  | { kind: 'injury'; change: InjuryChange }
  | { kind: 'lineup'; change: LineupChange };

export interface PublishedPickAvailabilityInput {
  pick: {
    id: string;
    status: string;
    metadata: Record<string, unknown> | null;
  };
  outbox: {
    pick_id: string;
    status: string;
    payload: unknown;
  } | null;
  /** Participants the pick depends on (the player of a prop). Empty: no update is planned. */
  participantIds: readonly string[];
}

/** `risk`: the player may not play, or plays less. `cleared`: the earlier risk went away. */
export type AvailabilityDirection = 'risk' | 'cleared';

export interface PlannedAvailabilityUpdate {
  key: string;
  pickId: string;
  kind: 'injury' | 'lineup';
  direction: AvailabilityDirection;
  participantId: string;
  playerName: string;
  previousStatus: string | null;
  currentStatus: string;
  reportedAt: string;
  destination: { guildId: string; channelId: string; capperId: string; audience: string };
}

export interface SkippedAvailabilityPick {
  pickId: string;
  reason: string;
}

export interface PublishedPickAvailabilityPlan {
  live: boolean;
  updates: PlannedAvailabilityUpdate[];
  skipped: SkippedAvailabilityPick[];
  /** Changes left out before any pick was considered, with the reason. */
  ignored: Array<{ participantId: string; kind: 'injury' | 'lineup'; reason: string }>;
  sent: number;
}

export type AvailabilityUpdateSender = (update: PlannedAvailabilityUpdate) => Promise<void>;

export interface PlanPublishedPickAvailabilityUpdatesOptions {
  /** Raw value of UNIT_TALK_PUBLISHED_PICK_UPDATES_LIVE. Only exactly `true` is on. */
  liveSwitch?: string | null | undefined;
  /** Keys already planned or sent, so a rerun adds nothing new. */
  alreadyPlanned?: ReadonlySet<string>;
  /** Never called unless the switch is on. */
  send?: AvailabilityUpdateSender;
  now?: Date;
}

const TRACK_ONLY = 'track-only';

/** Higher is worse for the player taking the field. */
const INJURY_RISK: Record<InjuryStatus, number | null> = {
  available: 0,
  confirmed: 0,
  probable: 1,
  questionable: 2,
  doubtful: 3,
  out: 4,
  unknown: null,
};

const LINEUP_RISK: Record<LineupStatus, number | null> = {
  starting: 0,
  bench: 1,
  inactive: 2,
  unknown: null,
};

interface NormalizedChange {
  kind: 'injury' | 'lineup';
  participantId: string;
  playerName: string;
  previousStatus: string | null;
  currentStatus: string;
  reportedAt: string;
  direction: AvailabilityDirection;
}

/**
 * The direction of a change, or why it is not an update. A change to or from an unknown
 * status says nothing about the pick, and a first report is a risk only when it is worse
 * than playing normally.
 */
export function classifyAvailabilityChange(
  change: AvailabilityChange,
): { direction: AvailabilityDirection } | { reason: string } {
  const scale: Record<string, number | null> = change.kind === 'injury' ? INJURY_RISK : LINEUP_RISK;
  const current = scale[change.change.currentStatus];
  if (current === null || current === undefined) {
    return { reason: `the new ${change.kind} status is unknown` };
  }
  const previousStatus = change.change.previousStatus;
  if (previousStatus === null) {
    return current > 0 ? { direction: 'risk' } : { reason: `a first ${change.kind} report of a player who plays` };
  }
  const previous = scale[previousStatus];
  if (previous === null || previous === undefined) {
    return { reason: `the earlier ${change.kind} status is unknown` };
  }
  if (current === previous) return { reason: `the ${change.kind} status did not change` };
  if (current > previous) return { direction: 'risk' };
  // Only a change back from a risk the member could have been told about.
  return previous > 0 ? { direction: 'cleared' } : { reason: `no earlier ${change.kind} risk to clear` };
}

function normalize(
  change: AvailabilityChange,
  now: Date,
): NormalizedChange | { reason: string } {
  const verdict = classifyAvailabilityChange(change);
  if ('reason' in verdict) return verdict;
  // The existing guard: a report with no time, or one too old, is not posted.
  const staleness = evaluateStalenessGuard(
    { participantId: change.change.participantId, status: 'unknown', lastUpdatedAt: change.change.reportedAt },
    now.toISOString(),
  );
  if (staleness.suppressed) {
    return { reason: `the report is ${staleness.reason === 'missing_timestamp' ? 'undated' : 'stale'}` };
  }
  return {
    kind: change.kind,
    participantId: change.change.participantId,
    playerName: change.change.playerName,
    previousStatus: change.change.previousStatus,
    currentStatus: change.change.currentStatus,
    reportedAt: change.change.reportedAt,
    direction: verdict.direction,
  };
}

/**
 * Plans updates. Returns the plan; sends only when the switch is exactly `true` and a
 * sender is given. Running it twice with the first run's keys adds nothing.
 */
export async function planPublishedPickAvailabilityUpdates(
  picks: readonly PublishedPickAvailabilityInput[],
  changes: readonly AvailabilityChange[],
  options: PlanPublishedPickAvailabilityUpdatesOptions = {},
): Promise<PublishedPickAvailabilityPlan> {
  const live = isPublishedPickUpdatesLive(options.liveSwitch);
  const now = options.now ?? new Date();
  const seen = new Set(options.alreadyPlanned ?? []);
  const updates: PlannedAvailabilityUpdate[] = [];
  const skipped: SkippedAvailabilityPick[] = [];
  const ignored: PublishedPickAvailabilityPlan['ignored'] = [];

  // The newest usable change per player and kind.
  const latest = new Map<string, NormalizedChange>();
  for (const change of changes) {
    const normalized = normalize(change, now);
    if ('reason' in normalized) {
      ignored.push({ participantId: change.change.participantId, kind: change.kind, reason: normalized.reason });
      continue;
    }
    const slot = `${normalized.kind}:${normalized.participantId}`;
    const existing = latest.get(slot);
    if (!existing || normalized.reportedAt > existing.reportedAt) latest.set(slot, normalized);
  }

  for (const { pick, outbox, participantIds } of picks) {
    if (pick.status !== 'posted') {
      skipped.push({ pickId: pick.id, reason: `the pick is ${pick.status}, not published and open` });
      continue;
    }
    if (pick.metadata?.['distributionMode'] === TRACK_ONLY) {
      skipped.push({ pickId: pick.id, reason: 'the pick is Track Only' });
      continue;
    }
    if (!outbox || outbox.pick_id !== pick.id || outbox.status !== 'sent') {
      skipped.push({ pickId: pick.id, reason: 'the pick has no delivered outbox row' });
      continue;
    }
    const pin = readPublishedPickDestination(outbox.payload);
    if (!pin) {
      skipped.push({ pickId: pick.id, reason: 'the delivered row has no readable pinned destination' });
      continue;
    }
    if (participantIds.length === 0) {
      skipped.push({ pickId: pick.id, reason: 'the pick depends on no known participant' });
      continue;
    }

    for (const participantId of new Set(participantIds)) {
      for (const kind of ['injury', 'lineup'] as const) {
        const change = latest.get(`${kind}:${participantId}`);
        if (!change) continue;
        const key = `${pick.id}:${kind}:${participantId}:${change.currentStatus}`;
        if (seen.has(key)) continue;
        seen.add(key);
        updates.push({
          key,
          pickId: pick.id,
          kind,
          direction: change.direction,
          participantId,
          playerName: change.playerName,
          previousStatus: change.previousStatus,
          currentStatus: change.currentStatus,
          reportedAt: change.reportedAt,
          destination: {
            guildId: pin.guildId,
            channelId: pin.channelId,
            capperId: pin.capperId,
            // A pin with no audience predates audiences and was a member delivery.
            audience: pin.audience ?? 'members',
          },
        });
      }
    }
  }

  updates.sort((left, right) => left.key.localeCompare(right.key));

  let sent = 0;
  if (live && options.send) {
    for (const update of updates) {
      await options.send(update);
      sent += 1;
    }
  }
  return { live, updates, skipped, ignored, sent };
}
