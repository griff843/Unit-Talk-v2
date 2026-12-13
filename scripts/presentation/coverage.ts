/** Read-only coverage: no resolver, fetch or persistence. An anon read client uses existing environment loading. */
import { createDatabaseClient, type Database } from '@unit-talk/db';
import {
  admittedUrl,
  ART_REGISTRY,
  RIGHTS_POLICY,
} from '../../packages/presentation-cards/src/art-rights.js';
interface Counts {
  total: number;
  hasArt: number;
  registryHost: number;
  policyAdmits: number;
}
type Participant = Database['public']['Tables']['participants']['Row'];
export function summarizeCoverage(
  rows: readonly Pick<Participant, 'sport' | 'participant_type' | 'metadata'>[],
): Record<string, Counts> {
  const groups: Record<string, Counts> = {};
  for (const row of rows) {
    const key = `${row.sport ?? 'unknown'}/${row.participant_type}`,
      count = (groups[key] ??= {
        total: 0,
        hasArt: 0,
        registryHost: 0,
        policyAdmits: 0,
      });
    count.total++;
    const metadata =
      row.metadata &&
      typeof row.metadata === 'object' &&
      !Array.isArray(row.metadata)
        ? row.metadata
        : {};
    const urls = [metadata['headshot_url'], metadata['logo_url']].filter(
      (v): v is string => typeof v === 'string',
    );
    const valid = urls.filter((url) => {
      try {
        return (
          new URL(url).protocol === 'https:' &&
          ART_REGISTRY[new URL(url).hostname]?.status !== 'refused'
        );
      } catch {
        return false;
      }
    });
    if (valid.length) count.hasArt++;
    if (valid.some((url) => ART_REGISTRY[new URL(url).hostname]))
      count.registryHost++;
    if (valid.some((url) => admittedUrl(url, RIGHTS_POLICY)))
      count.policyAdmits++;
  }
  return groups;
}
async function main() {
  const client = createDatabaseClient();
  const rows: Participant[] = [];
  let cursor: string | undefined;
  while (true) {
    let query = client
      .from('participants')
      .select('id,sport,participant_type,metadata')
      .order('id')
      .limit(1000);
    if (cursor) query = query.gt('id', cursor);
    const result = await query;
    if (result.error) throw new Error(result.error.message);
    const batch = result.data as Participant[];
    rows.push(...batch);
    if (batch.length < 1000) break;
    cursor = batch.at(-1)!.id;
  }
  console.log(
    JSON.stringify(
      { rightsPolicy: RIGHTS_POLICY, coverage: summarizeCoverage(rows) },
      null,
      2,
    ),
  );
}
if (process.argv[1]?.endsWith('coverage.ts'))
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
