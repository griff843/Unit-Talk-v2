import type { IncomingMessage, ServerResponse } from 'node:http';
import type { ApiRuntimeDependencies } from '../server.js';
import { writeJson } from '../http-utils.js';
import { listScoreDisputes } from '../score-dispute-list.js';

/**
 * GET /api/operator/score-disputes (operator only)
 *
 * WORK-2026122611: picks whose score the feed corrected after it was stored, and whose
 * result would change with it. Settling one again by hand, with the same result or another
 * one, answers it: `POST /api/picks/:id/settle`. Nothing here changes a settlement.
 */
export async function handleScoreDisputes(
  _request: IncomingMessage,
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
): Promise<void> {
  writeJson(response, 200, { ok: true, ...(await listScoreDisputes(runtime.repositories)) });
}
