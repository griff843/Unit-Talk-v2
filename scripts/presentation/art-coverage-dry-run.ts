import { readFile, writeFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { parseRightsPolicy } from '../../packages/presentation-cards/src/art-rights.js';
import {
  parseArtParticipants,
  summarizeArtCoverage,
} from '../../packages/presentation-cards/src/art-coverage.js';

export async function runArtCoverageDryRun(
  args: readonly string[],
): Promise<void> {
  const flags = new Map<string, string>();
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]!,
      value = args[i + 1];
    if (
      !['--input', '--rights-policy', '--out'].includes(key) ||
      !value ||
      value.startsWith('--') ||
      flags.has(key)
    )
      throw new Error(
        'Usage: --input <rows.json> --rights-policy <owner-accepted|documented-only> --out <report.json>',
      );
    flags.set(key, value);
  }
  const rightsPolicy = parseRightsPolicy(flags.get('--rights-policy'));
  const input = flags.get('--input'),
    output = flags.get('--out');
  if (!input || !output) throw new Error('Both --input and --out are required');
  const rows = parseArtParticipants(JSON.parse(await readFile(input, 'utf8')));
  await writeFile(
    output,
    JSON.stringify(summarizeArtCoverage(rows, rightsPolicy), null, 2) + '\n',
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  runArtCoverageDryRun(process.argv.slice(2)).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
