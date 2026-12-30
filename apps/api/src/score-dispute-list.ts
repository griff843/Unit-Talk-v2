import type { RepositoryBundle, SettlementRecord } from '@unit-talk/db';
import { SCORE_REVIEW_SKIP_REASONS } from './grading-service.js';
import { openScoreReview, type ScoreDispute } from './score-dispute.js';

const SETTLEMENT_READ_LIMIT = 5_000;
/** One database response carries at most this many rows, whatever the limit asks for. */
const RESPONSE_ROW_CAP = 1_000;
const GRADING_RUNS_READ = 5;

export interface DisputedPick extends ScoreDispute {
  pickId: string;
  pickStatus: string;
  market: string;
  selection: string;
  line: number | null;
  settledAt: string;
}

export interface ScoreDisputeList {
  /** Settled picks held out of recaps and records until a person settles them again. */
  disputes: DisputedPick[];
  /** Picks the last grading pass would not settle, because a score had already changed or could have. */
  heldBeforeSettling: { count: number; pickIds: string[] };
  /** False when a read hit its limit, so a pick may be missing from this list. */
  complete: boolean;
}

/** Every pick a corrected score has put in doubt (WORK-2026122611). Read only. */
export async function listScoreDisputes(
  repositories: Pick<RepositoryBundle, 'settlements' | 'picks' | 'gradeResults' | 'runs'>,
): Promise<ScoreDisputeList> {
  const review = openScoreReview(repositories);
  const [{ changes, complete }, settlements, gradingRuns] = await Promise.all([
    review.changes(),
    repositories.settlements.listRecent(SETTLEMENT_READ_LIMIT),
    repositories.runs.listByType('grading.run', GRADING_RUNS_READ),
  ]);

  const disputes: DisputedPick[] = [];
  if (changes.length > 0) {
    const rowsByPick = new Map<string, SettlementRecord[]>();
    for (const row of settlements) {
      const rows = rowsByPick.get(row.pick_id);
      if (rows) rows.push(row);
      else rowsByPick.set(row.pick_id, [row]);
    }
    for (const [pickId, read] of rowsByPick) {
      // A correction can be recent while the settlement it corrects is older than this read,
      // and the automatic settlement is what names the game.
      const ids = new Set(read.map((row) => row.id));
      const recent = read.some((row) => row.corrects_id !== null && !ids.has(row.corrects_id))
        ? await repositories.settlements.listByPick(pickId)
        : read;
      const dispute = (await review.forPick(pickId, recent))();
      if (!dispute) continue;
      const pick = await repositories.picks.findPickById(pickId);
      if (!pick) continue;
      disputes.push({
        pickId,
        pickStatus: pick.status,
        market: pick.market,
        selection: pick.selection,
        line: pick.line,
        settledAt: newestSettled(recent).settled_at,
        ...dispute,
      });
    }
  }

  return {
    disputes,
    heldBeforeSettling: readHeldPicks(
      gradingRuns
        .filter((run) => run.status !== 'running')
        .map((run) => run.details as { restricted?: boolean } | null)
        .find((details) => details?.restricted !== true),
    ),
    complete:
      complete &&
      settlements.length < SETTLEMENT_READ_LIMIT &&
      settlements.length !== RESPONSE_ROW_CAP,
  };
}

function newestSettled(rows: readonly SettlementRecord[]): SettlementRecord {
  return rows
    .filter((row) => row.status === 'settled')
    .reduce((newest, row) =>
      Date.parse(row.created_at) > Date.parse(newest.created_at) ? row : newest,
    );
}

/** The pass keeps at most 100 skipped picks, these ones first, so the count can exceed the ids. */
function readHeldPicks(details: unknown): { count: number; pickIds: string[] } {
  const { skipped_reasons: reasons, skipped_picks: picks } = (details ?? {}) as {
    skipped_reasons?: Record<string, number>;
    skipped_picks?: { pick_id: string; reason: string }[];
  };
  return {
    count: Object.entries(reasons ?? {})
      .filter(([reason]) => SCORE_REVIEW_SKIP_REASONS.has(reason))
      .reduce((total, [, count]) => total + count, 0),
    pickIds: (picks ?? [])
      .filter((pick) => SCORE_REVIEW_SKIP_REASONS.has(pick.reason))
      .map((pick) => pick.pick_id),
  };
}
