import type { CatalogPlan, Finding } from './planner.js';

const SHOWN = 25;

const SECTIONS: Array<[keyof CatalogPlan['findings'], string]> = [
  ['transfers', 'Transfers (stored team differs from the provider)'],
  ['staleLinks', 'Stale links (every roster read, player on none)'],
  ['missingLeagues', 'Leagues with no teams or no players'],
  ['conflicts', 'Conflicts (nothing changed)'],
  ['possibleDuplicates', 'Possible duplicates (not created)'],
  ['playerIdChanged', 'Player ids the provider replaced'],
  ['teamIdChanged', 'Team ids the provider replaced'],
  ['providerTeamsNotInCatalog', 'Provider teams without a catalog team (never created)'],
  ['catalogTeamsNotReturned', 'Catalog teams the provider did not return'],
  ['noProviderTeam', 'Players whose team could not be linked'],
  ['brokenLinks', 'Stored links that match no team'],
  ['nameDifferences', 'Name differences (stored name kept)'],
  ['providerLeaguesNotInCatalog', 'Provider leagues we do not map'],
  ['incompleteScopes', 'Reads that did not finish'],
];

export function renderReport(plan: CatalogPlan, secondRunChanges: number): string {
  const count = (kind: string) => plan.changes.filter((change) => change.kind === kind).length;
  const lines = [
    '# Reference catalog dry run',
    '',
    `Plan ${plan.planId}`,
    '',
    `Provider data read ${plan.observedAt}. Nothing was written.`,
    '',
    `- New players: ${count('new-player')}`,
    `- Transfers planned: ${count('transfer')}`,
    `- First team links: ${count('first-link')}`,
    `- Position or jersey number filled: ${count('detail-fill')}`,
    `- Proof fixtures excluded and kept: ${plan.proofFixturesExcluded}`,
    `- Unreadable provider rows: ${plan.unreadableProviderRows}`,
    `- Changes on an identical second run: ${secondRunChanges}`,
    ...plan.held.map((entry) => `- HELD: ${entry.reason}`),
    '',
    '| Sport | Read | Teams | Players | Links confirmed | Transfers | Stale | Not verified | New |',
    '|---|---|---:|---:|---:|---:|---:|---:|---:|',
    ...plan.coverage.map(
      (row) =>
        `| ${row.sport} | ${row.read} | ${row.catalogTeams} | ${row.catalogPlayers} | ${row.linksConfirmed} | ${row.transfers} | ${row.staleLinks} | ${row.linksUnverified} | ${row.newPlayers} |`,
    ),
    '',
  ];
  for (const [key, title] of SECTIONS) {
    const list: Finding[] = plan.findings[key];
    if (list.length === 0) continue;
    lines.push(`## ${title}: ${list.length}`, '');
    for (const entry of list.slice(0, SHOWN)) {
      lines.push(`- ${entry.sport} ${entry.name} (${entry.key}): ${entry.detail}`);
    }
    if (list.length > SHOWN) lines.push(`- ${list.length - SHOWN} more in plan.json`);
    lines.push('');
  }
  lines.push(`Baseline ${plan.baselineHash.slice(0, 16)}, provider data ${plan.snapshotHash.slice(0, 16)}`, '');
  return lines.join('\n');
}
