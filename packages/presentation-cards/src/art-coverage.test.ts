import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArtParticipants, summarizeArtCoverage } from './art-coverage.js';
import type { RightsPolicy } from './art-rights.js';
import type { ArtParticipant } from './resolvers.js';

const rows: ArtParticipant[] = [
  {
    canonicalId: 'a',
    sport: 'NHL',
    participantType: 'player',
    storedArtUrl: 'https://cms.nhl.bamgrid.com/a.png',
    providerIds: { nhl: '123' },
  },
  {
    canonicalId: 'b',
    sport: 'WNBA',
    participantType: 'team',
    storedArtUrl: 'https://a.espncdn.com/logo.png',
  },
  { canonicalId: 'c', sport: 'WNBA', participantType: 'player' },
  {
    canonicalId: 'd',
    sport: 'MMA',
    participantType: 'fighter',
    nameOnlyCandidate: {
      provider: 'espn',
      providerId: '456',
      name: 'Candidate',
    },
  },
  {
    canonicalId: 'e',
    sport: 'NHL',
    participantType: 'player',
    storedArtUrl: 'https://cms.nhl.bamgrid.com/b.png',
  },
];
test('coverage counts all statuses, dead-host absence, sports and participant types without mutation', () => {
  const before = JSON.stringify(rows);
  const report = summarizeArtCoverage(rows, 'owner-accepted');
  assert.deepEqual(report.total, {
    total: 5,
    'valid-stored': 1,
    resolved: 1,
    unresolvable: 2,
    'proposed-for-review': 1,
    deadHostAbsent: 2,
  });
  assert.equal(report.bySport.NHL?.total, 2);
  assert.equal(report.bySport.WNBA?.['valid-stored'], 1);
  assert.equal(report.byParticipantType.player?.total, 3);
  assert.equal(
    report.bySportAndParticipantType.MMA?.fighter?.['proposed-for-review'],
    1,
  );
  assert.equal(report.proposedForReview[0]?.canonicalId, 'd');
  assert.equal(report.proposedForReview[0]?.resolution.url, undefined);
  assert.deepEqual(
    report.proposedForReview[0]?.candidate,
    rows[3]?.nameOnlyCandidate,
  );
  assert.equal(JSON.stringify(rows), before);
});
test('empty input, policy refusal and arbitrary group keys are deterministic', () => {
  assert.equal(summarizeArtCoverage([], 'owner-accepted').total.total, 0);
  const report = summarizeArtCoverage(rows, 'documented-only');
  assert.equal(report.total.resolved, 0);
  assert.equal(report.total['valid-stored'], 0);
  assert.equal(report.total.unresolvable, 4);
  assert.equal(
    summarizeArtCoverage(
      [{ ...rows[0]!, sport: '__proto__' }],
      'owner-accepted',
    ).bySport['__proto__']?.total,
    1,
  );
  for (const value of [undefined, null, '', 'bad'])
    assert.throws(
      () => summarizeArtCoverage([], value as RightsPolicy),
      /rightsPolicy/,
    );
});
test('JSON projection rejects malformed rows and mappings', () => {
  assert.deepEqual(
    parseArtParticipants(JSON.parse(JSON.stringify(rows))),
    rows,
  );
  for (const value of [
    null,
    {},
    [null],
    [{}],
    [{ ...rows[0], providerIds: { nhl: 123 } }],
    [{ ...rows[0], providerIds: [] }],
    [{ ...rows[0], nameOnlyCandidate: {} }],
    [{ ...rows[0], artParticipantId: 1 }],
  ])
    assert.throws(() => parseArtParticipants(value));
});
test('offline CLI requires all flags and writes resolution report from local JSON', async () => {
  const { runArtCoverageDryRun } = await import(
    new URL(
      '../../../scripts/presentation/art-coverage-dry-run.ts',
      import.meta.url,
    ).href
  );
  const dir = await mkdtemp(join(tmpdir(), 'art-coverage-'));
  try {
    const input = join(dir, 'rows.json'),
      output = join(dir, 'report.json');
    await writeFile(input, JSON.stringify(rows));
    for (const args of [
      [],
      ['--input', input, '--out', output],
      ['--rights-policy', 'owner-accepted', '--out', output],
      ['--input', input, '--rights-policy', 'owner-accepted'],
      ['--input', input, '--rights-policy', 'invalid', '--out', output],
      ['--input', input, '--input', input],
      ['--unknown', input],
    ])
      await assert.rejects(runArtCoverageDryRun(args));
    await assert.rejects(access(output));
    await runArtCoverageDryRun([
      '--input',
      input,
      '--rights-policy',
      'owner-accepted',
      '--out',
      output,
    ]);
    assert.deepEqual(
      JSON.parse(await readFile(output, 'utf8')),
      JSON.parse(JSON.stringify(summarizeArtCoverage(rows, 'owner-accepted'))),
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
