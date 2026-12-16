import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveParticipantArt, type ArtParticipant } from './resolvers.js';
import { fetchAndCacheArt, usableArt } from './asset.js';
import { pickCard } from './templates.js';
import { basePick } from './fixtures.js';
import type { RightsPolicy } from './art-rights.js';

const row: ArtParticipant = {
  canonicalId: 'canonical-player',
  sport: 'NHL',
  participantType: 'player',
  providerIds: { nhl: '8478402' },
  storedArtUrl: 'https://cms.nhl.bamgrid.com/images/player.png',
};
test('dead NHL host counts as absent; NHL id mapping supplies current official URL', () => {
  assert.deepEqual(resolveParticipantArt(row, 'owner-accepted'), {
    status: 'resolved',
    url: 'https://assets.nhle.com/mugs/nhl/latest/8478402.png',
    provider: 'nhl',
    providerId: '8478402',
    reason:
      'Stored provider mapping on canonical row; image validation still required',
  });
  assert.equal(
    resolveParticipantArt({ ...row, providerIds: {} }, 'owner-accepted').status,
    'unresolvable',
  );
});
test('admitted stored URL is preserved exactly, ahead of provider mapping', () => {
  const storedArtUrl = 'https://cdn.nba.com/headshots/a.png?version=1';
  const result = resolveParticipantArt(
    { ...row, storedArtUrl },
    'owner-accepted',
  );
  assert.equal(result.status, 'valid-stored');
  assert.equal(result.url, storedArtUrl);
});
test('art identity mismatch refuses both stored and resolved art', () => {
  for (const storedArtUrl of [row.storedArtUrl!, 'https://cdn.nba.com/a.png']) {
    const result = resolveParticipantArt(
      { ...row, storedArtUrl, artParticipantId: 'someone-else' },
      'owner-accepted',
    );
    assert.equal(result.status, 'unresolvable');
    assert.equal(result.url, undefined);
  }
});
test('name-only candidate is review-only; canonical id and URL text never substitute for a mapping', () => {
  const result = resolveParticipantArt(
    {
      ...row,
      providerIds: {},
      nameOnlyCandidate: {
        provider: 'nhl',
        providerId: '123',
        name: 'Same Name',
      },
    },
    'owner-accepted',
  );
  assert.equal(result.status, 'proposed-for-review');
  assert.equal(result.url, undefined);
  assert.equal(
    resolveParticipantArt(
      { ...row, canonicalId: '8478402', providerIds: {} },
      'owner-accepted',
    ).status,
    'unresolvable',
  );
});
test('ESPN team and headshot URL rules use stored ids and normalized league', () => {
  for (const [league, participantType, path] of [
    ['NCAAF', 'team', 'teamlogos/ncaa/500'],
    ['WNBA', 'team', 'teamlogos/wnba/500'],
    ['NFL', 'player', 'headshots/nfl/players/full'],
    ['WNBA', 'player', 'headshots/wnba/players/full'],
    ['MMA', 'fighter', 'headshots/mma/players/full'],
    ['MMA', 'player', 'headshots/mma/players/full'],
  ] as const) {
    const result = resolveParticipantArt(
      {
        canonicalId: 'p',
        sport: 'sport',
        league: league.toLowerCase(),
        participantType,
        providerIds: { espn: '123' },
      },
      'owner-accepted',
    );
    assert.equal(result.status, 'resolved');
    assert.equal(result.url, `https://a.espncdn.com/i/${path}/123.png`);
  }
});
test('unsupported combinations, unsafe provider ids and unadmitted stored URLs refuse', () => {
  for (const providerId of ['', '0', '../123', '1?x=y', '-1', '1.5'])
    assert.equal(
      resolveParticipantArt(
        { ...row, providerIds: { nhl: providerId } },
        'owner-accepted',
      ).url,
      undefined,
    );
  assert.equal(
    resolveParticipantArt(
      { ...row, sport: 'unknown', providerIds: { espn: '1' } },
      'owner-accepted',
    ).url,
    undefined,
  );
  for (const storedArtUrl of [
    'bad',
    'http://cdn.nba.com/a.png',
    'https://unknown.example/a.png',
  ])
    assert.equal(
      resolveParticipantArt(
        { ...row, storedArtUrl, providerIds: {} },
        'owner-accepted',
      ).url,
      undefined,
    );
});
test('missing/invalid rightsPolicy throws; documented-only refuses stored and generated owner-accepted URLs', () => {
  for (const value of [undefined, null, '', 'invalid'])
    assert.throws(
      () => resolveParticipantArt(row, value as RightsPolicy),
      /rightsPolicy/,
    );
  for (const storedArtUrl of [
    row.storedArtUrl!,
    'https://assets.nhle.com/a.png',
  ]) {
    const result = resolveParticipantArt(
      { ...row, storedArtUrl },
      'documented-only',
    );
    assert.equal(result.status, 'unresolvable');
    assert.equal(result.url, undefined);
  }
});
test('resolved URL uses existing fetch validation and validation failure renders designed no-art card', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'art-resolver-'));
  try {
    const url = resolveParticipantArt(row, 'owner-accepted').url!;
    const bytes = await readFile(
      new URL('../assets/fixtures/nba-1628369.png', import.meta.url),
    );
    const good = await fetchAndCacheArt(row.canonicalId, url, {
      cacheDir,
      rightsPolicy: 'owner-accepted',
      fetchImpl: async () =>
        new Response(bytes, {
          status: 201,
          headers: { 'content-type': 'image/png' },
        }),
    });
    assert.ok(good);
    assert.match(good.sha256, /^[a-f0-9]{64}$/);
    assert.equal(usableArt(good, 'wrong-id', 'owner-accepted'), null);
    for (const [index, response] of [
      new Response('bad', {
        status: 200,
        headers: { 'content-type': 'image/png' },
      }),
      new Response(null, { status: 404 }),
    ].entries()) {
      const art = await fetchAndCacheArt(row.canonicalId, url, {
        cacheDir: join(cacheDir, String(index)),
        rightsPolicy: 'owner-accepted',
        fetchImpl: async () => response,
      });
      assert.equal(art, null);
      const pick = { ...basePick, participantId: row.canonicalId };
      assert.deepEqual(
        pickCard(
          { ...pick, ...(art ? { art } : {}) },
          { rightsPolicy: 'owner-accepted' },
        ),
        pickCard(pick, { rightsPolicy: 'owner-accepted' }),
      );
      assert.equal(
        pickCard(pick, { rightsPolicy: 'owner-accepted' }).assets.length,
        0,
      );
    }
  } finally {
    await rm(cacheDir, { recursive: true, force: true });
  }
});
test('package runtime source reads no ambient environment', async () => {
  const directory = new URL('./', import.meta.url);
  for (const file of await readdir(directory))
    if (file.endsWith('.ts') && !file.endsWith('.test.ts'))
      assert.doesNotMatch(
        await readFile(new URL(file, directory), 'utf8'),
        /process\s*(?:\.\s*env|\[\s*['"]env['"]\s*\])/,
      );
});
