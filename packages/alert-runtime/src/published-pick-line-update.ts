/**
 * WORK-2026122105: plan one line-move update per published pick, addressed to the
 * pick's own pinned destination. With the switch off (the default) this only plans:
 * nothing is posted or enqueued, and no sender is ever called.
 *
 * Input is published picks (the pick, its delivered outbox row, and the pick's provider
 * identity and position, resolved by the caller) and line-move detections. This order
 * adds no caller that posts.
 */
import {
  classifyPublishedPickLineMove,
  isPublishedPickUpdatesLive,
  readPublishedPickDestination,
  type PublishedPickPosition,
  type PublishedPickUpdateVerdict,
} from '@unit-talk/domain';
import {
  classifyMovement,
  type AlertThresholdConfig,
  type LineMovementDetection,
} from './alert-agent-service.js';

/** The provider identity a pick was graded and priced against. */
export interface PublishedPickIdentity {
  providerEventId: string;
  providerMarketKey: string;
  providerParticipantId: string | null;
}

export interface PublishedPickInput {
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
  identity: PublishedPickIdentity | null;
  position: PublishedPickPosition | null;
}

export interface PlannedPublishedPickUpdate {
  key: string;
  pickId: string;
  tier: 'watch' | 'notable' | 'alert-worthy';
  verdict: Extract<PublishedPickUpdateVerdict, { kind: 'helps' | 'hurts' }>;
  destination: { guildId: string; channelId: string; capperId: string; audience: string };
  move: { oldLine: number; newLine: number; currentSnapshotAt: string; bookmaker: string | null };
}

export interface SkippedPublishedPick {
  pickId: string;
  reason: string;
}

export interface PublishedPickLinePlan {
  live: boolean;
  updates: PlannedPublishedPickUpdate[];
  skipped: SkippedPublishedPick[];
  sent: number;
}

export type PublishedPickUpdateSender = (update: PlannedPublishedPickUpdate) => Promise<void>;

export interface PlanPublishedPickLineUpdatesOptions {
  /** Raw value of UNIT_TALK_PUBLISHED_PICK_UPDATES_LIVE. Only exactly `true` is on. */
  liveSwitch?: string | null | undefined;
  thresholds?: AlertThresholdConfig;
  /** Keys already planned or sent, so a rerun adds nothing new. */
  alreadyPlanned?: ReadonlySet<string>;
  /** Never called in this order unless the switch is on. */
  send?: PublishedPickUpdateSender;
}

const TRACK_ONLY = 'track-only';

function skip(pickId: string, reason: string): SkippedPublishedPick {
  return { pickId, reason };
}

function readMovedSide(detection: LineMovementDetection): 'over' | 'under' | null {
  const side = detection.metadata['dominantSide'];
  return side === 'over' || side === 'under' ? side : null;
}

function readBookmaker(detection: LineMovementDetection): string | null {
  const book = detection.metadata['bookmaker'];
  return typeof book === 'string' && book.length > 0 ? book : null;
}

/**
 * The detection, typed by the pick's own market. The shared detector names a market from
 * its key, and SGO's game keys (`points-all-game-ou`, `points-all-game-sp`) do not match
 * its patterns, so it calls them player props and applies prop thresholds. The pick knows
 * its market, and `sameIdentity` has already matched the key, so a line move is judged as
 * the pick's market. A moneyline pick needs a moneyline price move.
 */
function typeForPick(
  detection: LineMovementDetection,
  position: PublishedPickPosition,
): LineMovementDetection | null {
  if (position.marketType === 'moneyline') {
    return detection.marketType === 'moneyline' ? detection : null;
  }
  if (detection.marketType === 'moneyline') return null;
  return { ...detection, marketType: position.marketType };
}

function sameIdentity(identity: PublishedPickIdentity, detection: LineMovementDetection): boolean {
  return (
    identity.providerEventId === detection.providerEventId &&
    identity.providerMarketKey === detection.marketKey &&
    (identity.providerParticipantId ?? null) === (detection.participantId ?? null)
  );
}

export interface DeliveredPick {
  identity: PublishedPickIdentity;
  position: PublishedPickPosition;
  destination: PlannedPublishedPickUpdate['destination'];
}

/** The one gate for every update to a published pick: who may get one, and where it goes. */
export function resolveDeliveredPick(input: PublishedPickInput): DeliveredPick | { reason: string } {
  const { pick, outbox, identity, position } = input;
  if (pick.status !== 'posted') return { reason: `the pick is ${pick.status}, not published and open` };
  if (pick.metadata?.['distributionMode'] === TRACK_ONLY) return { reason: 'the pick is Track Only' };
  if (!outbox || outbox.pick_id !== pick.id || outbox.status !== 'sent') {
    return { reason: 'the pick has no delivered outbox row' };
  }
  const pin = readPublishedPickDestination(outbox.payload);
  if (!pin) return { reason: 'the delivered row has no readable pinned destination' };
  if (!identity || !position) return { reason: 'the pick has no resolved market identity' };
  return {
    identity,
    position,
    destination: {
      guildId: pin.guildId,
      channelId: pin.channelId,
      capperId: pin.capperId,
      // A pin with no audience predates audiences and was a member delivery.
      audience: pin.audience ?? 'members',
    },
  };
}

/**
 * Plans updates. Returns the plan; sends only when the switch is exactly `true` and a
 * sender is given. Running it twice with the first run's keys adds nothing.
 */
export async function planPublishedPickLineUpdates(
  picks: readonly PublishedPickInput[],
  detections: readonly LineMovementDetection[],
  options: PlanPublishedPickLineUpdatesOptions = {},
): Promise<PublishedPickLinePlan> {
  const live = isPublishedPickUpdatesLive(options.liveSwitch);
  const seen = new Set(options.alreadyPlanned ?? []);
  const updates: PlannedPublishedPickUpdate[] = [];
  const skipped: SkippedPublishedPick[] = [];

  for (const input of picks) {
    const { pick } = input;
    const resolved = resolveDeliveredPick(input);
    if ('reason' in resolved) {
      skipped.push(skip(pick.id, resolved.reason));
      continue;
    }
    const { identity, position, destination } = resolved;

    // The strongest qualifying move per tier on the pick's own market.
    const best = new Map<PlannedPublishedPickUpdate['tier'], PlannedPublishedPickUpdate>();
    for (const detection of detections) {
      if (!sameIdentity(identity, detection)) continue;
      const typed = typeForPick(detection, position);
      if (!typed) continue;
      const signal = classifyMovement(typed, options.thresholds);
      if (!signal) continue; // below the existing alert thresholds for the pick's market
      const verdict = classifyPublishedPickLineMove(position, {
        marketType: typed.marketType,
        newLine: detection.newLine,
        oldLine: detection.oldLine,
        movedSide: readMovedSide(detection),
      });
      if (verdict.kind === 'no-update') continue;
      const key = `${pick.id}:line-move:${signal.tier}`;
      const candidate: PlannedPublishedPickUpdate = {
        key,
        pickId: pick.id,
        tier: signal.tier,
        verdict,
        destination,
        move: {
          oldLine: detection.oldLine,
          newLine: detection.newLine,
          currentSnapshotAt: detection.currentSnapshotAt,
          bookmaker: readBookmaker(detection),
        },
      };
      const existing = best.get(signal.tier);
      if (!existing || candidate.move.currentSnapshotAt > existing.move.currentSnapshotAt) {
        best.set(signal.tier, candidate);
      }
    }

    for (const update of best.values()) {
      if (seen.has(update.key)) continue;
      seen.add(update.key);
      updates.push(update);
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
  return { live, updates, skipped, sent };
}
