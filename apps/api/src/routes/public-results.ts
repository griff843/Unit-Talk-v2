import type { ServerResponse } from 'node:http';
import type { ResultsRecord } from '@unit-talk/domain';
import type { ApiRuntimeDependencies } from '../server.js';
import { writeJson } from '../http-utils.js';
import { getResultsRecord } from '../results-record-service.js';

const FRESH_MS = 60_000;
const RETRY_MS = 10_000;

interface Held {
  read: Promise<ResultsRecord>;
  /** Infinity while the read runs, so everyone who asks meanwhile waits for the same one. */
  until: number;
}
const held = new WeakMap<ApiRuntimeDependencies, Held>();

/** Off unless exactly true. Showing results publicly is Griff's decision. */
export function publicResultsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['UNIT_TALK_PUBLIC_RESULTS_ENABLED']?.trim() === 'true';
}

/**
 * Anyone can call this, so the number of callers must not decide how often the database is
 * read: one read at a time, then at most one a minute, or one every ten seconds after a failure.
 */
function readOnce(runtime: ApiRuntimeDependencies): Promise<ResultsRecord> {
  const current = held.get(runtime);
  if (current && runtime.now() < current.until) return current.read;
  const next: Held = {
    read: getResultsRecord(runtime.repositories, runtime.now()),
    until: Infinity,
  };
  held.set(runtime, next);
  next.read.then(
    () => {
      next.until = runtime.now() + FRESH_MS;
    },
    (error: unknown) => {
      next.until = runtime.now() + RETRY_MS;
      runtime.logger.error(
        'Public results read failed',
        error instanceof Error ? error : new Error('Results unavailable'),
      );
    },
  );
  return next.read;
}

/** GET /api/public/results: the settled official record for the website. It needs no key. */
export async function handlePublicResults(
  response: ServerResponse,
  runtime: ApiRuntimeDependencies,
): Promise<void> {
  let data: ResultsRecord;
  try {
    data = await readOnce(runtime);
  } catch {
    return writeJson(response, 503, {
      ok: false,
      error: {
        code: 'PUBLIC_RESULTS_UNAVAILABLE',
        message: 'Results are temporarily unavailable. Please try again shortly.',
      },
    });
  }
  writeJson(response, 200, { ok: true, data });
}
