import type { CatalogPlan, Finding } from './planner.js';

const SECTIONS: Array<[keyof CatalogPlan['findings'], string]> = [
  ['transfers', 'Transfers (stored team differs from the provider)'],
  ['staleLinks', 'Stale links (every roster complete, player on none)'],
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
    `- Team links corrected (same team, SGO's id): ${count('link-fix')}`,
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
  const rosters = plan.coverage.flatMap((row) => row.teams.map((entry) => ({ sport: row.sport, ...entry })));
  if (rosters.length > 0) {
    lines.push(
      '## Rosters read, by team',
      '',
      '| Sport | Team | Read | Players listed | Rows naming another team |',
      '|---|---|---|---:|---:|',
      ...rosters.map((entry) => `| ${entry.sport} | ${entry.team} | ${entry.providerTeam ? (entry.read ? 'yes' : 'no') : 'no SGO team'} | ${entry.players} | ${entry.others} |`),
      '',
    );
  }
  // New players are counted by team, so the public report does not republish whole rosters.
  const teams = changesByTeam(plan);
  if (teams.length > 0) {
    lines.push(
      '## Changes by team',
      '',
      '| Sport | Team | New | Linked | Moves in | Moves out | Details filled |',
      '|---|---|---:|---:|---:|---:|---:|',
      ...teams.map((row) => `| ${row.sport} | ${row.team} | ${row.created} | ${row.linked} | ${row.movedIn} | ${row.movedOut} | ${row.filled} |`),
      '',
    );
  }
  for (const [key, title] of SECTIONS) {
    const list: Finding[] = plan.findings[key];
    if (list.length === 0) continue;
    lines.push(`## ${title}: ${list.length}`, '');
    for (const entry of list) {
      lines.push(`- ${entry.sport} ${entry.name} (${entry.key}): ${entry.detail}`);
    }
    lines.push('');
  }
  lines.push(`Baseline ${plan.baselineHash.slice(0, 16)}, provider data ${plan.snapshotHash.slice(0, 16)}`, '');
  return lines.join('\n');
}

function changesByTeam(plan: CatalogPlan) {
  const rows = new Map<string, { sport: string; team: string; created: number; linked: number; movedIn: number; movedOut: number; filled: number }>();
  const add = (sport: string, team: unknown, column: 'created' | 'linked' | 'movedIn' | 'movedOut' | 'filled') => {
    const name = typeof team === 'string' ? team : '(no team)';
    const key = `${sport} ${name}`;
    const row = rows.get(key) ?? { sport, team: name, created: 0, linked: 0, movedIn: 0, movedOut: 0, filled: 0 };
    row[column] += 1;
    rows.set(key, row);
  };
  for (const change of plan.changes) {
    const team = change.input.metadata.team_external_id ?? change.before?.teamExternalId;
    if (change.kind === 'new-player') add(change.sport, team, 'created');
    else if (change.kind === 'first-link' || change.kind === 'link-fix') add(change.sport, team, 'linked');
    else if (change.kind === 'detail-fill') add(change.sport, team, 'filled');
    else {
      add(change.sport, team, 'movedIn');
      add(change.sport, change.before?.teamExternalId, 'movedOut');
    }
  }
  return [...rows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
}
