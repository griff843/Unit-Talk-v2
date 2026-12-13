import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import {
  parseRightsPolicy,
  admits,
  admittedUrl,
  usableArt,
  validatedArt,
  loadCachedArt,
  fetchAndCacheArt,
  loadLeagueLogos,
  pickCard,
  settlementCard,
  recapCard,
  capperCard,
  leaderboardCard,
  renderCard,
  discordPreview,
  type RightsPolicy,
} from './index.js';
import { basePick, settlementFixtures } from './fixtures.js';
const { summarizeCoverage } = await import(
  new URL('../../../scripts/presentation/coverage.ts', import.meta.url).href
);

test('each public render, coverage and admission entry point refuses missing or invalid rightsPolicy', async () => {
  for (const value of [undefined, null, '', 'unknown']) {
    // Emulate untyped callers without weakening production parameter types.
    const rightsPolicy = value as RightsPolicy;
    for (const call of [
      () => parseRightsPolicy(value),
      () => admits('owned', rightsPolicy),
      () => admittedUrl('invalid-url', rightsPolicy),
      () => usableArt(undefined, 'p', rightsPolicy),
      () => pickCard(basePick, { rightsPolicy }),
      () => settlementCard(settlementFixtures[0]!, { rightsPolicy }),
      () => recapCard(null, { rightsPolicy }),
      () =>
        capperCard(
          {
            name: 'Test',
            record: '0–0',
            units: 0,
            roiPercent: 0,
            sampleSize: 0,
          },
          { rightsPolicy },
        ),
      () => leaderboardCard([], { rightsPolicy }),
      () => summarizeCoverage([], rightsPolicy),
    ])
      assert.throws(call, /rightsPolicy/);
    for (const call of [
      () => validatedArt('p', 'invalid-url', Buffer.alloc(0), rightsPolicy),
      () =>
        loadCachedArt('p', 'invalid-url', {
          cacheDir: '/unused',
          rightsPolicy,
        }),
      () =>
        fetchAndCacheArt('p', 'invalid-url', {
          cacheDir: '/unused',
          rightsPolicy,
        }),
      () => loadLeagueLogos(rightsPolicy),
      () =>
        discordPreview(
          Buffer.alloc(0),
          { width: 1, height: 1 },
          360,
          rightsPolicy,
        ),
    ])
      await assert.rejects(call, /rightsPolicy/);
    let built = false;
    assert.equal(
      await renderCard(
        'pick',
        '1',
        {},
        () => {
          built = true;
          return pickCard(basePick, { rightsPolicy: 'owner-accepted' });
        },
        { rightsPolicy },
      ),
      null,
    );
    assert.equal(built, false);
  }
});

test('presentation source contains no environment access', async () => {
  for (const name of await readdir(new URL('./', import.meta.url))) {
    if (!name.endsWith('.ts')) continue;
    const source = await readFile(new URL(name, import.meta.url), 'utf8');
    assert.doesNotMatch(
      source,
      /process\s*(?:\.\s*env|\[\s*['"]env['"]\s*\])/,
      name,
    );
  }
});

test('omitted policy arguments refuse before rendering or asset I/O', async () => {
  for (const [entry, args] of [
    [pickCard, [basePick]],
    [settlementCard, [settlementFixtures[0]]],
    [recapCard, [null]],
    [capperCard, [{}]],
    [leaderboardCard, [[]]],
    [admits, ['owned']],
    [admittedUrl, ['invalid-url']],
    [usableArt, [undefined, 'p']],
    [summarizeCoverage, [[]]],
  ] as const)
    assert.throws(
      () => Reflect.apply(entry, undefined, [...args]),
      /rightsPolicy/,
    );
  for (const [entry, args] of [
    [validatedArt, ['p', 'invalid-url', Buffer.alloc(0)]],
    [loadCachedArt, ['p', 'invalid-url']],
    [fetchAndCacheArt, ['p', 'invalid-url']],
    [loadLeagueLogos, []],
    [discordPreview, [Buffer.alloc(0), { width: 1, height: 1 }, 360]],
  ] as const)
    await assert.rejects(
      async () => Reflect.apply(entry, undefined, [...args]),
      /rightsPolicy/,
    );
  assert.equal(
    await Reflect.apply(renderCard, undefined, [
      'pick',
      '1',
      {},
      () => {
        throw new Error('must not build');
      },
    ]),
    null,
  );
});

test('render refuses a card built under a different policy', async () => {
  assert.equal(
    await renderCard(
      'pick',
      '1',
      {},
      () => pickCard(basePick, { rightsPolicy: 'owner-accepted' }),
      { rightsPolicy: 'documented-only' },
    ),
    null,
  );
});
