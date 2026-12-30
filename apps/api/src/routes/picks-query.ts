import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AuthContext } from '../auth.js';
import type { ApiRuntimeDependencies } from '../server.js';
import { writeJson, readOptionalInteger } from '../http-utils.js';
import type { CanonicalPick } from '@unit-talk/contracts';
import {
  filterMemberVisibleDeliveryPicks,
  readNewestOfficialPicks,
  readsOfficialPicksOnly,
} from '../capper-delivery-authorization.js';

const VALID_STATUSES: Set<CanonicalPick['lifecycleState']> = new Set([
  'draft',
  'validated',
  'awaiting_approval',
  'queued',
  'posted',
  'settled',
  'voided',
]);

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;

/**
 * GET /api/picks?status=validated,queued,posted&limit=50
 *
 * Read-only query endpoint for pick lists filtered by lifecycle status.
 * Used by discord-bot for /results. Operator trace remains a separate reader.
 * Same policy as the member pick list: an operator or the bot's service key. The
 * bot gets the newest official picks.
 */
export async function handlePicksQuery(
  request: IncomingMessage,
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
): Promise<void> {
  const url = new URL(request.url ?? '/', 'http://127.0.0.1');
  const statusParam = url.searchParams.get('status');

  if (!statusParam) {
    return writeJson(response, 400, {
      ok: false,
      error: {
        code: 'MISSING_STATUS',
        message:
          'Query parameter "status" is required (comma-separated lifecycle states)',
      },
    });
  }

  const requestedStatuses = statusParam.split(',').map((s) => s.trim());
  const invalid = requestedStatuses.filter(
    (s) => !VALID_STATUSES.has(s as CanonicalPick['lifecycleState']),
  );
  if (invalid.length > 0) {
    return writeJson(response, 400, {
      ok: false,
      error: {
        code: 'INVALID_STATUS',
        message: `Invalid status values: ${invalid.join(', ')}. Valid: ${[...VALID_STATUSES].join(', ')}`,
      },
    });
  }

  const rawLimit = readOptionalInteger(url.searchParams.get('limit'));
  const limit = Math.min(rawLimit ?? DEFAULT_LIMIT, MAX_LIMIT);

  const { picks: pickRepository, outbox } = runtime.repositories;
  const picks = readsOfficialPicksOnly((request as IncomingMessage & { auth?: AuthContext }).auth)
    ? await readNewestOfficialPicks(runtime.repositories, requestedStatuses, limit)
    : await filterMemberVisibleDeliveryPicks(
        await pickRepository.listByLifecycleStates(
          requestedStatuses as CanonicalPick['lifecycleState'][],
          limit,
        ),
        outbox,
      );
  if (!picks) {
    return writeJson(response, 503, {
      ok: false,
      error: { code: 'OFFICIAL_PICKS_UNAVAILABLE', message: 'Official picks cannot be established' },
    });
  }
  writeJson(response, 200, { ok: true, picks, count: picks.length });
}
