import type { ServerResponse } from 'node:http';
import type { ApiRuntimeDependencies } from '../server.js';
import { writeJson } from '../http-utils.js';
import { getResultsRecord } from '../results-record-service.js';

/**
 * GET /api/public/results
 *
 * The settled official record for the website. It needs no key, because it returns only what
 * is public once a pick is settled. The website keeps a copy, so visitors don't reach this.
 */
export async function handlePublicResults(
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
): Promise<void> {
  try {
    writeJson(response, 200, {
      ok: true,
      data: await getResultsRecord(runtime.repositories, runtime.now()),
    });
  } catch (error) {
    runtime.logger.error(
      'Public results read failed',
      error instanceof Error ? error : new Error('Results unavailable'),
    );
    writeJson(response, 503, {
      ok: false,
      error: {
        code: 'PUBLIC_RESULTS_UNAVAILABLE',
        message: 'Results are temporarily unavailable. Please try again shortly.',
      },
    });
  }
}
