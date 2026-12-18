import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiRuntimeDependencies } from '../server.js';
import { writeJson, readOptionalInteger } from '../http-utils.js';
import { filterMemberVisibleDeliveryPicks } from '../capper-delivery-authorization.js';
import { readReplacedResult } from '../settlement-correction.js';

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/**
 * GET /api/settlements/recent?limit=50
 *
 * Read-only query endpoint for recent settlement records.
 * Used by discord-bot for /results command.
 *
 * One row per pick, the result in effect: a row that a later one corrects is
 * left out, and the correction carries `corrected` and `previous_result`, so a member sees the
 * corrected result labelled as one instead of two results for the same pick.
 */
export async function handleSettlementsRecent(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const rawLimit = readOptionalInteger(url.searchParams.get('limit'));
  const limit = Math.min(rawLimit ?? DEFAULT_LIMIT, MAX_LIMIT);

  const rows = await runtime.repositories.settlements.listRecent(limit);
  const picks = await runtime.repositories.picks.findPicksByIds([
    ...new Set(rows.map((row) => row.pick_id)),
  ]);
  const visible = new Set(
    (
      await filterMemberVisibleDeliveryPicks(
        [...picks.values()],
        runtime.repositories.outbox,
      )
    ).map((pick) => pick.id),
  );
  // Newest first, and a correction is always newer than the row it replaces, so
  // a replaced row never reaches this page without its correction.
  const replaced = new Set(rows.map((row) => row.corrects_id));
  const settlements = await Promise.all(
    rows
      .filter((row) => visible.has(row.pick_id) && !replaced.has(row.id))
      .map(async (row) => {
        if (row.corrects_id === null) return row;
        const { corrected, previousResult } = readReplacedResult(
          row,
          await runtime.repositories.settlements.listByPick(row.pick_id),
        );
        return corrected
          ? { ...row, corrected, previous_result: previousResult }
          : row;
      }),
  );

  writeJson(response, 200, {
    ok: true,
    settlements,
    count: settlements.length,
  });
}
