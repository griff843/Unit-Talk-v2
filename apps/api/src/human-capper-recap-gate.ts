import {
  humanCapperRecapControl,
  humanDeliveryTargets,
  isHumanCapperDeliveryAuthorized,
  isMemberVisibleDeliveryAudience,
} from '@unit-talk/contracts';
import type { PickRecord, RepositoryBundle } from '@unit-talk/db';
import type { ScoreDispute } from './score-dispute.js';

/**
 * WORK-2026092901: whether recap traffic about human-capper picks is stopped.
 *
 * Recaps -- the per-pick settlement recap and the daily/weekly/monthly
 * aggregate -- are posted by direct Discord `fetch`, not through the outbox,
 * so the worker's kill-switch check never sees them. Before this gate the only
 * control over them was the `official-picks` switch itself, so releasing that
 * switch for one watched pick would also have released every recap about
 * every previously settled human-capper pick.
 *
 * Recaps are therefore stopped unless BOTH controls are released:
 *   - `official-picks`: no member delivery, no recap about it;
 *   - `human-capper-recaps`: its own, separate release.
 *
 * Fail closed throughout: a bundle without a kill-switch repository, or a
 * control with no row, is stopped (`isKilled` treats an unknown key as
 * killed). The first controlled release un-kills `official-picks` only; this
 * control stays killed until Griff separately decides recaps.
 */
export async function isHumanCapperRecapStopped(
  repositories: Partial<Pick<RepositoryBundle, 'killSwitch'>>,
): Promise<boolean> {
  const killSwitch = repositories.killSwitch;
  if (!killSwitch) {
    return true;
  }

  const [deliveryKilled, recapsKilled] = await Promise.all([
    killSwitch.isKilled(humanDeliveryTargets[0]),
    killSwitch.isKilled(humanCapperRecapControl),
  ]);
  return deliveryKilled || recapsKilled;
}

/**
 * WORK-2026121526: why a settled pick's result notice must not post, or null if it may.
 *
 * The notice is posted by direct `fetch`, so it must answer to the switch of the target
 * the pick was delivered to, whoever the pick belongs to. Anything uncertain holds it:
 * no switch reader, no switch row, a failed read, or a target that cannot be named.
 * A pick in the official channel without an authorization never posts, even with every
 * switch on (WORK-2026121579).
 * `discord:canary` is exempt, as it is in the worker. A null target means the pick was
 * never delivered; there is then no channel to post to.
 */
export async function readResultNoticeHold(
  deliveredTarget: string | null,
  humanCapperAuthorized: boolean,
  repositories: Partial<Pick<RepositoryBundle, 'killSwitch'>>,
): Promise<RecapDeliveryStop | 'delivery-not-authorized' | null> {
  try {
    const isOfficial = deliveredTarget === `discord:${humanDeliveryTargets[0]}`;
    if (
      (humanCapperAuthorized || isOfficial) &&
      (await isHumanCapperRecapStopped(repositories))
    ) {
      return 'human-capper-recap-stopped';
    }
    if (isOfficial && !humanCapperAuthorized) {
      return 'delivery-not-authorized';
    }
    if (deliveredTarget === null || deliveredTarget === 'discord:canary') {
      return null;
    }
    if (!deliveredTarget.startsWith('discord:')) {
      return 'delivery-target-unknown';
    }
    const stopped =
      !repositories.killSwitch ||
      (await repositories.killSwitch.isKilled(
        deliveredTarget.slice('discord:'.length),
      ));
    return stopped ? 'delivery-switch-engaged' : null;
  } catch {
    return 'delivery-switch-unreadable';
  }
}

/** Why a settled pick is left out of a daily, weekly or monthly recap. */
export type RecapLeftOutReason =
  | 'no-final-result'
  | 'earlier-recap'
  | ScoreDispute['reason']
  | 'evidence-only'
  | 'track-only'
  | 'private-audience'
  | 'never-delivered'
  | 'canary-delivery'
  | 'delivery-not-authorized'
  | RecapDeliveryStop;

/** The reasons that mean a switch is off or could not be checked. */
export const recapDeliveryStops = [
  'human-capper-recap-stopped',
  'delivery-switch-engaged',
  'delivery-switch-unreadable',
  'delivery-target-unknown',
  'delivery-unreadable',
  'settlement-history-unreadable',
] as const;
export type RecapDeliveryStop = (typeof recapDeliveryStops)[number];

/**
 * WORK-2026121526: which picks a recap must leave out, and why. It decides on where the
 * pick was delivered and that target's switch, and never sees the result.
 *
 * Each switch is read once, so one recap cannot be half stopped. A read that fails holds
 * only the picks that depend on it.
 */
export async function readRecapHolds(
  picks: readonly PickRecord[],
  repositories: Pick<RepositoryBundle, 'outbox'> &
    Partial<Pick<RepositoryBundle, 'killSwitch'>>,
): Promise<Map<string, RecapLeftOutReason>> {
  const switches = readEachSwitchOnce(repositories.killSwitch);
  const holds = new Map<string, RecapLeftOutReason>();
  for (let start = 0; start < picks.length; start += 8) {
    await Promise.all(
      picks.slice(start, start + 8).map(async (pick) => {
        const hold = await readRecapHold(pick, repositories.outbox, switches);
        if (hold) holds.set(pick.id, hold);
      }),
    );
  }
  return holds;
}

async function readRecapHold(
  pick: PickRecord,
  outbox: RepositoryBundle['outbox'],
  switches: Partial<Pick<RepositoryBundle, 'killSwitch'>>,
): Promise<RecapLeftOutReason | null> {
  if (!isMemberVisibleDeliveryAudience(pick.metadata)) return 'private-audience';
  let rows;
  try {
    rows = await outbox.listByPickId(pick.id);
  } catch {
    return 'delivery-unreadable';
  }
  if (rows.some((row) => row.pick_id !== pick.id)) return 'delivery-unreadable';
  if (
    !isMemberVisibleDeliveryAudience(
      pick.metadata,
      rows.map((row) => row.payload),
    )
  ) {
    return 'private-audience';
  }
  const target = findPickDelivery(rows)?.target ?? null;
  if (target === null) return 'never-delivered';
  // A canary result notice goes back to the canary channel; a recap would not.
  if (target === 'discord:canary') return 'canary-delivery';
  return readResultNoticeHold(
    target,
    isHumanCapperDeliveryAuthorized(pick.metadata as Record<string, unknown> | null),
    switches,
  );
}

function readEachSwitchOnce(
  killSwitch: RepositoryBundle['killSwitch'],
): Partial<Pick<RepositoryBundle, 'killSwitch'>> {
  if (!killSwitch) return {};
  const reads = new Map<string, Promise<boolean>>();
  return {
    killSwitch: {
      isKilled: (target) => {
        let read = reads.get(target);
        if (!read) {
          read = killSwitch.isKilled(target);
          reads.set(target, read);
        }
        return read;
      },
      setKilled: (input) => killSwitch.setKilled(input),
      listAll: () => killSwitch.listAll(),
    },
  };
}

/**
 * The row that says where a pick was delivered: its newest sent one. A recap files its own
 * row under its best pick, which says where the recap went, so those never count.
 * `rows` are newest first, as `listByPickId` returns them.
 */
export function findPickDelivery<
  T extends { status: string; idempotency_key: string | null },
>(rows: readonly T[]): T | null {
  return (
    rows.find(
      (row) => row.status === 'sent' && !row.idempotency_key?.startsWith('recap:'),
    ) ?? null
  );
}
