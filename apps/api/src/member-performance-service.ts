import { createHash } from 'node:crypto';
import {
  readHumanCapperDeliveryAuthorization,
  readPinnedDeliveryDestination,
  readSettledOdds,
  readSmartFormDistributionMode,
  isMemberVisibleDeliveryAudience,
} from '@unit-talk/contracts';
import type {
  CapperRow,
  PickRecord,
  ReceiptRecord,
  RepositoryBundle,
} from '@unit-talk/db';
import {
  aggregateMemberPerformance,
  resolvePublicPerformanceSettlement,
  type MemberPerformanceOptions,
  type PublicPerformanceRecord,
} from '@unit-talk/domain';
import { openScoreReview } from './score-dispute.js';
import { readReplacedResult } from './settlement-correction.js';

const MAX_PICKS = 50_000;
const MAX_PUBLIC_CANDIDATES = 10_000;
const MAX_PROVENANCE_ROWS = 20_000;
const OFFICIAL_TARGET = 'discord:official-picks';

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** A fingerprint is internal evidence, never part of the public response. */
function fingerprint(value: unknown): string {
  function ordered(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(ordered);
    if (input !== null && typeof input === 'object') {
      return Object.fromEntries(
        Object.entries(input)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, child]) => [key, ordered(child)]),
      );
    }
    return input;
  }
  return createHash('sha256')
    .update(JSON.stringify(ordered(value)))
    .digest('hex');
}

export function isCandidate(pick: PickRecord): boolean {
  const metadata = record(pick.metadata);
  if (!isMemberVisibleDeliveryAudience(metadata)) return false;
  if (
    !['smart-form', 'alert-agent', 'api', 'discord', 'discord-bot'].includes(
      pick.source,
    )
  )
    return false;
  if (readSmartFormDistributionMode(metadata) !== 'delivery-eligible')
    return false;
  if (readHumanCapperDeliveryAuthorization(metadata)?.decision !== 'authorized')
    return false;
  // Explicit test/private provenance always overrides an otherwise official-looking row.
  if (
    [
      'fixture',
      'isFixture',
      'simulation',
      'isSimulation',
      'testRun',
      'isTest',
      'internal',
      'private',
      'isPrivate',
    ].some((key) => metadata[key] === true)
  )
    return false;
  if (
    ['proof_issue', 'proof_fixture_id', 'proof_script', 'test_key'].some(
      (key) => metadata[key] != null,
    )
  )
    return false;
  if (
    typeof metadata['eventName'] === 'string' &&
    /^(system generated|unique event|live test|guard test|board.*test|test event|proof)/i.test(
      metadata['eventName'],
    )
  )
    return false;
  if (metadata['visibility'] != null && metadata['visibility'] !== 'public')
    return false;
  if (metadata['runtimeMode'] != null && metadata['runtimeMode'] !== 'live')
    return false;
  return true;
}

async function readPopulation(
  repositories: RepositoryBundle,
): Promise<PickRecord[]> {
  // The approved repository implementation owns complete, count-checked
  // pagination. Requesting the full population avoids an out-of-range final
  // offset request, which PostgREST can reject rather than returning [].
  const rows = await repositories.picks.listByLifecycleStates([
    'settled',
    'voided',
  ]);
  if (rows.length > MAX_PICKS)
    throw new Error('Performance population exceeds read budget');
  const ids = new Set<string>();
  let previous: PickRecord | undefined;
  for (const pick of rows) {
    if (
      !pick.id ||
      ids.has(pick.id) ||
      !Number.isFinite(Date.parse(pick.created_at)) ||
      (pick.status !== 'settled' && pick.status !== 'voided')
    ) {
      throw new Error('Performance population is inconsistent');
    }
    if (
      previous &&
      (pick.created_at < previous.created_at ||
        (pick.created_at === previous.created_at && pick.id <= previous.id))
    ) {
      throw new Error('Performance population ordering is inconsistent');
    }
    ids.add(pick.id);
    previous = pick;
  }
  return rows;
}

/** A post that a receipt proves members could see. */
export interface DeliveredPost {
  payload: Record<string, unknown>;
  postedAt: string;
}

export interface CapperRecapSource {
  performance: PublicPerformanceRecord;
  pick: PickRecord;
  replaced: ReturnType<typeof readReplacedResult>;
  /** Oldest first, never empty. */
  posts: DeliveredPost[];
}

async function readSnapshot(repositories: RepositoryBundle) {
  const picks = await readPopulation(repositories);
  const candidates = picks.filter(isCandidate);
  if (candidates.length > MAX_PUBLIC_CANDIDATES)
    throw new Error('Performance provenance exceeds read budget');
  const records: PublicPerformanceRecord[] = [];
  const sources: CapperRecapSource[] = [];
  const scoreReview = openScoreReview(repositories);
  const evidence: unknown[] = [picks];
  const cappers = new Map<string, Promise<CapperRow | null>>();
  const findCapper = (id: string) => {
    const known = cappers.get(id) ?? repositories.cappers!.findById(id);
    cappers.set(id, known);
    return known;
  };
  // A few requests for all picks, with a bound on how many run at once. Asking for each pick
  // took 41 s at 301 picks, because the API and its database are on different continents.
  const ids = candidates.map((pick) => pick.id);
  const [outboxes, histories] = await Promise.all([
    repositories.outbox.listByPickIds(ids),
    repositories.settlements.listByPickIds(ids),
    // Kept for the check below, so the names cost no extra round trip.
    ...(repositories.cappers
      ? [...new Set(candidates.flatMap((pick) => pick.capper_id ?? []))].map(findCapper)
      : []),
  ]);
  let provenanceRows = 0;
  for (const rows of outboxes.values()) provenanceRows += rows.length;
  if (provenanceRows > MAX_PROVENANCE_ROWS) {
    throw new Error('Performance delivery history exceeds read budget');
  }
  const latestReceipts = await repositories.receipts.findLatestByOutboxIds(
    candidates.flatMap((pick) => {
      const outbox = outboxes.get(pick.id) ?? [];
      return isMemberVisibleDeliveryAudience(pick.metadata, outbox.map((row) => row.payload))
        ? outbox.filter((row) => row.target === OFFICIAL_TARGET).map((row) => row.id)
        : [];
    }),
    'discord.message',
  );
  const batch = await Promise.all(
    candidates.map(async (pick) => {
      const outbox = outboxes.get(pick.id);
      const settlements = histories.get(pick.id);
      if (!outbox || !settlements) {
        throw new Error('Performance history is incomplete');
      }
      if (
        new Set(outbox.map((row) => row.id)).size !== outbox.length ||
        outbox.some((row) => row.pick_id !== pick.id)
      ) {
        throw new Error('Performance delivery history is inconsistent');
      }
      const deliveries = outbox.filter(
        (row) => row.target === OFFICIAL_TARGET,
      );
      if (!isMemberVisibleDeliveryAudience(pick.metadata, outbox.map((row) => row.payload))) {
        return { evidence: [pick.id, outbox], source: null };
      }
      const receipts: Array<ReceiptRecord | null> = deliveries.map(
        (row) => latestReceipts.get(row.id) ?? null,
      );
      const posts = deliveries.flatMap((row, index): DeliveredPost[] => {
        const receipt = receipts[index];
        const payload = record(receipt?.payload);
        const pin = readPinnedDeliveryDestination(row.payload);
        const proven =
          receipt?.outbox_id === row.id &&
          receipt.receipt_type === 'discord.message' &&
          receipt.status === 'sent' &&
          typeof receipt.channel === 'string' &&
          /^\d{16,22}$/.test(receipt.channel) &&
          typeof receipt.external_id === 'string' &&
          /^\d{16,22}$/.test(receipt.external_id) &&
          payload['adapter'] === 'discord' &&
          payload['dryRun'] === false &&
          payload['target'] === OFFICIAL_TARGET &&
          payload['outboxId'] === row.id &&
          payload['messageId'] === receipt.external_id &&
          payload['channelId'] === receipt.channel &&
          pin !== null &&
          pin.channelId === receipt.channel &&
          pin.capperId === pick.capper_id &&
          payload['capperId'] === pin.capperId &&
          payload['guildId'] === pin.guildId &&
          payload['route'] === 'capper-pinned';
        return proven
          ? [{ payload: record(row.payload), postedAt: receipt.recorded_at }]
          : [];
      });
      posts.sort((a, b) => Date.parse(a.postedAt) - Date.parse(b.postedAt));
      const baseEvidence: unknown[] = [pick.id, outbox, receipts];
      if (posts.length === 0) {
        // A posted/sent candidate with missing or ambiguous receipt evidence
        // cannot safely become either a public result or a silent omission.
        if (
          pick.posted_at !== null ||
          receipts.some((receipt) => receipt !== null)
        ) {
          throw new Error(
            'Performance public delivery cannot be established',
          );
        }
        return { evidence: baseEvidence, source: null };
      }
      const authorization = readHumanCapperDeliveryAuthorization(
        record(pick.metadata),
      );
      if (
        !pick.capper_id ||
        authorization?.capperId !== pick.capper_id ||
        !repositories.cappers
      ) {
        throw new Error(
          'Performance canonical attribution cannot be established',
        );
      }
      const capper = await findCapper(pick.capper_id);
      if (
        !capper ||
        capper.id !== pick.capper_id ||
        !capper.display_name.trim()
      ) {
        throw new Error('Performance canonical capper is unavailable');
      }
      // WORK-2026121535: a manual review is not a result. The result that answers it starts
      // the chain; every other rule of the resolver still applies.
      const reviews = new Set<string | null>(
        settlements
          .filter((row) => row.status === 'manual_review')
          .map((row) => row.id),
      );
      const settlement = resolvePublicPerformanceSettlement(
        pick.id,
        settlements
          .filter((row) => row.status !== 'manual_review')
          .map((row) =>
            reviews.has(row.corrects_id) ? { ...row, corrects_id: null } : row,
          ),
      );
      if (
        pick.status === 'voided' &&
        settlement.result !== 'void' &&
        settlement.result !== 'cancelled'
      ) {
        throw new Error('Performance lifecycle and settlement disagree');
      }
      if (
        pick.status === 'settled' &&
        (!pick.settled_at || !Number.isFinite(Date.parse(pick.settled_at)))
      ) {
        throw new Error('Performance settlement time is unavailable');
      }
      // WORK-2026122611: a result the feed later contradicted is not counted either way
      // until a person settles it. `GET /api/operator/score-disputes` lists these picks.
      const dispute = (await scoreReview.forPick(pick, settlements))();
      if (dispute) {
        return {
          evidence: [...baseEvidence, capper, settlements, dispute],
          source: null,
          held: true,
        };
      }
      const performance: PublicPerformanceRecord = {
        pickId: pick.id,
        capperId: capper.id,
        capperName: capper.display_name,
        sport: pick.sport_id,
        odds: readSettledOdds(
          settlements.find((row) => row.id === settlement.id)?.payload,
          pick.odds,
        ),
        stakeUnits: pick.stake_units,
        settlement,
      };
      return {
        evidence: [...baseEvidence, capper, settlements],
        source: {
          performance,
          pick,
          replaced: readReplacedResult(
            settlements.find((row) => row.id === settlement.id) ?? settlement,
            settlements,
          ),
          posts,
        },
      };
    }),
  );
  let heldForReview = 0;
  for (const result of batch) {
    evidence.push(result.evidence);
    if ('held' in result) heldForReview++;
    if (result.source) {
      records.push(result.source.performance);
      sources.push(result.source);
    }
  }
  return { records, sources, heldForReview, fingerprint: fingerprint(evidence) };
}

export async function readStableSnapshot(repositories: RepositoryBundle) {
  const first = await readSnapshot(repositories);
  const second = await readSnapshot(repositories);
  if (first.fingerprint !== second.fingerprint)
    throw new Error('Performance changed during read');
  // This is bounded change detection, not a transactional cross-query snapshot.
  return second;
}

export interface CapperRecapPick {
  market: string;
  selection: string;
  result: 'win' | 'loss' | 'push' | 'void';
  /** True when this result replaced an earlier one. */
  corrected: boolean;
  previousResult: 'win' | 'loss' | 'push' | 'void' | null;
  /** Null when the stake or the winning price is not recorded. Never assumed. */
  profitLossUnits: number | null;
  /** Not shown to members until closing prices can be trusted (WORK-2026121554 and 1563). */
  clvPercent: null;
  stakeUnits: number | null;
  settledAt: string;
}

export function recapResult(result: string | null): CapperRecapPick['result'] | null {
  if (result === 'cancelled') return 'void';
  return result === 'win' ||
    result === 'loss' ||
    result === 'push' ||
    result === 'void'
    ? result
    : null;
}

function recapProfitLoss(
  result: CapperRecapPick['result'],
  stake: number | null,
  odds: number | null,
): number | null {
  if (stake === null || !Number.isFinite(stake) || stake <= 0) return null;
  if (result === 'push' || result === 'void') return 0;
  if (result === 'loss') return -stake;
  if (odds === null || !Number.isFinite(odds) || Math.abs(odds) < 100)
    return null;
  return stake * (odds > 0 ? odds / 100 : 100 / Math.abs(odds));
}

/** A capper's latest settled official picks, newest first. */
export async function getCapperRecap(
  repositories: RepositoryBundle,
  options: { capper: string; limit: number },
): Promise<{ submittedBy: string; picks: CapperRecapPick[] }> {
  const { sources } = await readStableSnapshot(repositories);
  const wanted = options.capper.trim().toLowerCase();
  const matches = sources.filter(
    ({ performance }) =>
      performance.capperId.trim().toLowerCase() === wanted ||
      performance.capperName.trim().toLowerCase() === wanted,
  );
  if (new Set(matches.map(({ performance }) => performance.capperId)).size > 1)
    throw new Error('Capper name matches more than one capper');
  return {
    submittedBy: matches[0]?.performance.capperName ?? options.capper,
    picks: matches
      .sort(
        (left, right) =>
          Date.parse(right.performance.settlement.settled_at) -
            Date.parse(left.performance.settlement.settled_at) ||
          right.pick.id.localeCompare(left.pick.id),
      )
      .slice(0, options.limit)
      .map(({ performance, pick, replaced }) => {
        const { settlement } = performance;
        const result = recapResult(settlement.result);
        if (result === null) throw new Error('Unsupported settlement result');
        return {
          market: pick.market,
          selection: pick.selection,
          result,
          corrected: replaced.corrected,
          previousResult: recapResult(replaced.previousResult),
          profitLossUnits: recapProfitLoss(result, pick.stake_units, performance.odds),
          clvPercent: null,
          stakeUnits: pick.stake_units,
          settledAt: settlement.settled_at,
        };
      }),
  };
}

/** Read-only public aggregates; no request can widen the eligibility predicate. */
export async function getMemberPerformance(
  repositories: RepositoryBundle,
  options: MemberPerformanceOptions,
) {
  const { records } = await readStableSnapshot(repositories);
  return aggregateMemberPerformance(records, options);
}
