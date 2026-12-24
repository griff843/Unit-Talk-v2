import { pathToFileURL } from 'node:url';
import { loadEnvironment } from '@unit-talk/config';
import {
  collectConfiguredSgoApiKeyCandidates,
  resolveActiveSgoApiKey,
  type SgoApiKeyCandidate,
  type SgoApiKeyProbe,
} from '../apps/ingestor/src/sgo-key-manager.js';

/** What the usage guard answers when a live request has no budget to charge (WORK-2026121119). */
const REFUSED_BY_OUR_GUARD = 'ingestor.budget_missing';

export type SgoKeyStatus = 'active' | 'not_configured' | 'not_tested' | 'no_working_key';

/**
 * A key our own guard kept back was never shown to SGO, so it must not read as a bad key.
 * One untested key is enough: "no working key" is only true once every key was tried.
 */
export function describeSgoKeyStatus(
  candidates: readonly SgoApiKeyCandidate[],
  selection: { active: SgoApiKeyCandidate | null; probes: readonly SgoApiKeyProbe[] },
): { status: SgoKeyStatus; message: string; exitCode: 0 | 1 | 2 } {
  if (selection.active) {
    return { status: 'active', message: 'SGO accepted this key.', exitCode: 0 };
  }
  if (candidates.length === 0) {
    return { status: 'not_configured', message: 'No SGO API key is configured.', exitCode: 1 };
  }
  if (selection.probes.some((probe) => probe.notSent || probe.reason?.startsWith(REFUSED_BY_OUR_GUARD))) {
    return {
      status: 'not_tested',
      message:
        'Nothing is known about the key: our own usage guard refused the request, so SGO was never asked. ' +
        'This command has no usage budget. Do not replace the key because of this result.',
      exitCode: 2,
    };
  }
  return {
    status: 'no_working_key',
    message: 'SGO was asked and no configured key passed. See each probe for the reason.',
    exitCode: 1,
  };
}

async function main() {
  const env = loadEnvironment();
  const candidates = collectConfiguredSgoApiKeyCandidates(env);
  const selection = await resolveActiveSgoApiKey(candidates);
  const { status, message, exitCode } = describeSgoKeyStatus(candidates, selection);

  console.log(
    JSON.stringify(
      {
        service: 'ingestor.sgo-key-status',
        status,
        message,
        configuredKeys: candidates.map((candidate) => ({
          source: candidate.source,
          tag: candidate.tag,
        })),
        activeKey: selection.active
          ? {
              source: selection.active.source,
              tag: selection.active.tag,
            }
          : null,
        probes: selection.probes,
      },
      null,
      2,
    ),
  );

  process.exitCode = exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main().catch((error: unknown) => {
    console.error(
      JSON.stringify(
        {
          service: 'ingestor.sgo-key-status',
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        },
        null,
        2,
      ),
    );
    process.exitCode = 1;
  });
}
