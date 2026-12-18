import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import type {
  RecapSummary,
  RecapPickLine,
  SettlementView,
  PerformanceRow,
} from './types.js';
import assert from 'node:assert/strict';
import { readFile, mkdtemp, cp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  EMBLEM_PATHS,
  parseRightsPolicy,
  admittedUrl,
  admits,
  OWNER_DECISION,
  ART_REGISTRY,
  loadLeagueLogos,
  validatedArt,
  usableArt,
  pickCard,
  recapCard,
  recapMetrics,
  units,
  decimal,
  RenderCache,
  renderCard,
  loadFontCss,
  sha256,
  fit,
  measure,
  type Card,
  type PickView,
} from './index.js';
import {
  fixtureMatrix,
  pickFixtures,
  basePick,
  recapFixtures,
} from './fixtures.js';
const root = new URL('../', import.meta.url);
const bytes = await readFile(new URL('assets/fixtures/nba-1628369.png', root));
const url = 'https://cdn.nba.com/headshots/tatum.png';
function checkLayout(card: Card) {
  for (const box of card.boxes) {
    assert.ok(
      box.x >= 56 &&
        box.y >= 35 &&
        box.x + box.width <= 1144.01 &&
        box.y + box.height <= card.height - 35,
      `${card.templateId} unsafe ${box.id}: ${JSON.stringify(box)}`,
    );
  }
  for (const [i, a] of card.boxes.entries())
    for (const b of card.boxes.slice(i + 1)) {
      const overlaps =
        a.x < b.x + b.width - 0.1 &&
        a.x + a.width > b.x + 0.1 &&
        a.y < b.y + b.height - 0.1 &&
        a.y + a.height > b.y + 0.1;
      assert.ok(!overlaps, `${card.templateId} overlap ${a.id}/${b.id}`);
    }
}
test('approved emblem paths exactly equal Smart Form source', async () => {
  const source = await readFile(
    new URL('../../apps/smart-form/app/submit/components/BrandLogo.tsx', root),
    'utf8',
  );
  assert.deepEqual(
    EMBLEM_PATHS,
    [...source.matchAll(/<path fill="currentColor" d="([^"]+)"/g)].map(
      (m) => m[1],
    ),
  );
});
test('bundled Barlow fonts and license retain approved sha256', async () => {
  const hashes: Record<string, string> = {
    'Barlow-SemiBold.ttf':
      '86577cb32f8abe3673db53ca0f4221e6856751a4f6730c867e00f720f8bb1fc5',
    'BarlowCondensed-Bold.ttf':
      'e476562ec9c1e16cf16475895b511f08c804f438cc9a9f80a44ea50a0eeb5b65',
    'BarlowCondensed-Medium.ttf':
      '262bd143292ce479ee0cd09a42b47ab173fca8e9c6eb5ed0b5c8a845bc371d17',
    'BarlowCondensed-SemiBold.ttf':
      '7b619d14bc2327509a9ef32b0890f709626f7ecc9ff61191c2a4314c5499d2d9',
    'OFL.txt':
      '186d750eb496a4c17a76385f82be6aea2ac1cf2de074a811d63786cf374ea73f',
  };
  for (const [name, hash] of Object.entries(hashes))
    assert.equal(
      sha256(await readFile(new URL('fonts/' + name, root))),
      hash,
      name,
    );
});
test('parseRightsPolicy(undefined) throws; only explicit valid policies are accepted', () => {
  assert.throws(() => parseRightsPolicy(undefined), /rightsPolicy/);
  assert.equal(parseRightsPolicy('owner-accepted'), 'owner-accepted');
  assert.equal(parseRightsPolicy('documented-only'), 'documented-only');
  for (const value of ['', 'public', 'OWNER-ACCEPTED'])
    assert.throws(() => parseRightsPolicy(value));
  for (const entry of Object.values(ART_REGISTRY))
    if (entry.status === 'owner-accepted')
      assert.equal(entry.decision, OWNER_DECISION);
});
for (const policy of ['owner-accepted', 'documented-only'] as const) {
  test(`${policy}: refused never renders; all registry URL gates fail closed`, () => {
    for (const bad of [
      'https://cms.nhl.bamgrid.com/a.png',
      'http://cdn.nba.com/a.png',
      'https://user:pass@cdn.nba.com/a.png',
      'https://cdn.nba.com:444/a.png',
      'https://cdn.nba.com.attacker.test/a.png',
    ])
      assert.equal(admittedUrl(bad, policy), null);
    assert.equal(admits('refused', policy), false);
    assert.equal(admits('owned', policy), true);
    assert.equal(admits('documented', policy), true);
  });
  test(`${policy}: participant-ID check mutation control falls back on mismatch`, async () => {
    const art = await validatedArt(
      basePick.participantId,
      url,
      bytes,
      'owner-accepted',
    );
    assert.ok(art);
    const wrong = { ...art, participantId: 'other' };
    assert.equal(usableArt(wrong, basePick.participantId, policy), null);
    const card = pickCard(
      { ...basePick, art: wrong },
      { rightsPolicy: policy },
    );
    assert.match(card.svg, /MATCHUP/);
    assert.equal(
      card.assets.some((a) => a.participantId === 'other'),
      false,
    );
  });
  test(`${policy}: deployment scope mutation control falls back outside private-server`, async () => {
    const art = await validatedArt(
      basePick.participantId,
      url,
      bytes,
      'owner-accepted',
    );
    assert.ok(art);
    assert.equal(
      usableArt(art, basePick.participantId, policy, 'public'),
      null,
    );
    assert.match(
      pickCard({ ...basePick, art }, { rightsPolicy: policy, scope: 'public' })
        .svg,
      /MATCHUP/,
    );
  });
  test(`${policy}: complete fixture matrix is byte deterministic, safe, disjoint and contains no forbidden content`, async () => {
    const leagueLogos = await loadLeagueLogos(policy),
      fontCss = await loadFontCss();
    const art = await validatedArt(
      basePick.participantId,
      url,
      bytes,
      'owner-accepted',
    );
    assert.ok(art);
    const picks = pickFixtures.flatMap((p) => [
      p,
      { ...p, art: { ...art, participantId: p.participantId } },
    ]);
    for (const fixture of fixtureMatrix(picks)) {
      const ctx = { rightsPolicy: policy, leagueLogos, fontCss };
      const first = fixture.build(ctx),
        second = fixture.build(ctx);
      assert.equal(first.length, second.length);
      first.forEach((card, i) => {
        assert.equal(card.svg, second[i]!.svg, fixture.id);
        checkLayout(card);
        assert.doesNotMatch(
          card.svg
            .replace(/<style>[\s\S]*?<\/style>/g, '')
            .replace(/href="data:[^"]*"/g, '') +
            ' ' +
            card.altText,
          /\b(confidence|edge|probability|ev|clv|lock)\b/i,
        );
        assert.doesNotMatch(card.svg, /(?:href|src)="https?:/);
        assert.doesNotMatch(card.svg, /<(?:circle|ellipse|polygon)\b/);
        assert.ok(
          [...card.svg.matchAll(/href="([^"]+)"/g)].every((m) =>
            m[1]!.startsWith('data:'),
          ),
        );
        if (policy === 'documented-only') {
          assert.equal(card.assets.length, 0);
          assert.doesNotMatch(card.svg, /data:image/);
        }
      });
    }
  });
}
test('owner-accepted cached art renders; documented-only has no third-party bytes', async () => {
  const art = await validatedArt(
    basePick.participantId,
    url,
    bytes,
    'owner-accepted',
  );
  assert.ok(art);
  const owner = pickCard(
    { ...basePick, art },
    { rightsPolicy: 'owner-accepted' },
  );
  assert.match(owner.svg, /data:image/);
  assert.doesNotMatch(owner.svg, /MATCHUP/);
  assert.equal(owner.rightsPolicy, 'owner-accepted');
  assert.equal(owner.assets[0]!.rightsStatus, 'owner-accepted');
  const documented = pickCard(
    { ...basePick, art },
    { rightsPolicy: 'documented-only' },
  );
  assert.doesNotMatch(documented.svg, /data:image/);
  assert.match(documented.svg, /MATCHUP/);
  assert.equal(
    usableArt(
      { ...art, dataUri: art.dataUri.slice(0, -4) + 'AAAA' },
      basePick.participantId,
      'owner-accepted',
    ),
    null,
  );
});
test('each supported league uses its official logo; MMA promotion comes from canonical promotion only', async () => {
  const logos = await loadLeagueLogos('owner-accepted');
  assert.equal(Object.keys(logos).length, 10);
  for (const key of Object.keys(logos)) {
    const pick = {
      ...basePick,
      sport: ['ufc', 'pfl'].includes(key) ? 'MMA' : key.toUpperCase(),
      ...(['ufc', 'pfl'].includes(key) ? { promotion: key.toUpperCase() } : {}),
    };
    const card = pickCard(pick, {
      rightsPolicy: 'owner-accepted',
      leagueLogos: logos,
    });
    assert.ok(
      card.assets.some((a) => a.participantId === 'league:' + key),
      key,
    );
  }
  const card = pickCard(
    { ...basePick, sport: 'MMA', headline: 'UFC athlete' },
    { rightsPolicy: 'owner-accepted', leagueLogos: logos },
  );
  assert.equal(card.assets.length, 0);
  assert.match(card.svg, /MMA<\/text>/);
});
test('missing and tampered league files fall back to framed text', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'ut-leagues-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await cp(new URL('assets/leagues/', root), dir, { recursive: true });
  await writeFile(join(dir, 'nba.png'), 'tampered');
  await rm(join(dir, 'nfl.png'));
  const logos = await loadLeagueLogos('owner-accepted', 'private-server', dir);
  assert.equal(logos['nba'], undefined);
  assert.equal(logos['nfl'], undefined);
  assert.match(
    pickCard(basePick, { rightsPolicy: 'owner-accepted', leagueLogos: logos })
      .svg,
    /NBA<\/text>/,
  );
});
test('rendering and template construction perform no network I/O', async (t) => {
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error('network forbidden');
  };
  t.after(() => {
    globalThis.fetch = original;
  });
  const logos = await loadLeagueLogos('owner-accepted');
  const fontCss = await loadFontCss();
  for (const f of fixtureMatrix())
    for (const card of f.build({
      rightsPolicy: 'owner-accepted',
      leagueLogos: logos,
      fontCss,
    }))
      assert.ok(
        await renderCard(
          card.templateId,
          card.templateVersion,
          f.input,
          () => card,
          // This test is about network access, not speed. Real rasterizing passes the
          // default 2 s limit on a busy CI runner, and a null result looked like a failure.
          { rightsPolicy: 'owner-accepted', deadlineMs: 30_000 },
        ),
      );
});
test('recap canonical parity, complete pagination and null-summary behavior', () => {
  assert.equal(recapCard(null, { rightsPolicy: 'owner-accepted' }), null);
  for (const source of recapFixtures) {
    // Deliberately inconsistent totals prove templates display, rather than derive, the supplied summary.
    const summary = {
      ...source,
      netUnits: 123.456,
      roiPercent: -7.891,
      totalRiskedUnits: 99.999,
      totalPicks: 987,
      record: '81–29',
    };
    const pages = recapCard(summary, { rightsPolicy: 'owner-accepted' })!;
    for (const card of pages)
      for (const value of recapMetrics(summary)) {
        assert.ok(card.svg.includes(value), value);
        assert.ok(card.altText.includes(value), value);
      }
    assert.equal(
      pages.flatMap((card) => card.boxes.filter((b) => /^pick-\d+$/.test(b.id)))
        .length,
      summary.picks.length,
    );
    for (let i = 0; i < summary.picks.length; i++)
      assert.equal(
        pages.filter((card) => card.boxes.some((b) => b.id === `pick-${i}`))
          .length,
        1,
      );
    assert.ok(
      pages.every((card) => card.altText.includes(summary.sampleContext)),
    );
    if (summary.unknownStakeCount)
      assert.ok(
        pages.every((card) =>
          card.svg.includes(`UNKNOWN STAKE ${summary.unknownStakeCount}`),
        ),
      );
  }
});
test('recap zero baseline uses a common true scale for positive and negative per-pick values', () => {
  const source = recapFixtures[0]!;
  const summary = {
    ...source,
    picks: [
      { ...source.picks[0]!, profitLossUnits: 2 },
      { ...source.picks[0]!, profitLossUnits: -4 },
    ],
  };
  const svg = recapCard(summary, { rightsPolicy: 'owner-accepted' })![0]!.svg;
  assert.match(svg, /<rect x="56" y="332" width="391.68" height="24"/);
  assert.match(svg, /<rect x="600" y="356" width="391.68" height="48"/);
});
test('glyph advances fit long names around PICK; floor then ellipsis', () => {
  assert.ok(measure('WWWW', 40) > measure('iiii', 40));
  const value = fit('W'.repeat(100), 100, 50, 16);
  assert.equal(value.size, 16);
  assert.ok(value.text.endsWith('…'));
  assert.ok(value.width <= 100);
  assert.equal(units(1.7142857), '+1.71u');
  assert.equal(decimal(-1.945), '-1.94');
});
test('confidence field mutation control is rejected by the pick view model', () => {
  // @ts-expect-error This directive becomes an error if confidence is added to PickView.
  const bad: PickView = { ...basePick, confidence: 99 };
  assert.ok(!Object.keys(basePick).includes('confidence'));
  const card = pickCard(bad, { rightsPolicy: 'owner-accepted' });
  assert.doesNotMatch(card.svg + card.altText, /confidence/i);
});
test('graceful sharp error, rejected build and slow asset return null within the overall deadline', async () => {
  const card = pickCard(basePick, { rightsPolicy: 'owner-accepted' });
  assert.equal(
    await renderCard('forced', '1', {}, () => card, {
      rightsPolicy: 'owner-accepted',
      rasterize: async () => {
        throw new Error('forced sharp failure');
      },
      cache: new RenderCache(),
    }),
    null,
  );
  assert.equal(
    await renderCard(
      'throw',
      '1',
      {},
      () => {
        throw new Error('bad asset');
      },
      { rightsPolicy: 'owner-accepted' },
    ),
    null,
  );
  const start = performance.now();
  let resolveBuild: ((card: Card) => void) | undefined;
  const slow = new Promise<Card>((resolve) => {
    resolveBuild = resolve;
  });
  assert.equal(
    await renderCard('slow', '1', {}, () => slow, {
      rightsPolicy: 'owner-accepted',
      deadlineMs: 30,
    }),
    null,
  );
  assert.ok(performance.now() - start < 250);
  resolveBuild!(card);
  assert.equal(
    await renderCard('too-tall', '1', {}, () => ({ ...card, height: 4097 }), {
      rightsPolicy: 'owner-accepted',
    }),
    null,
  );
  assert.equal(
    await renderCard('too-big', '1', {}, () => card, {
      rightsPolicy: 'owner-accepted',
      rasterize: async () => Buffer.alloc(8 * 1024 * 1024 + 1),
      cache: new RenderCache(),
    }),
    null,
  );
});
test('render cache canonical key, policy separation and LRU byte cap', async () => {
  const cache = new RenderCache(10000);
  let calls = 0;
  const build = () => pickCard(basePick, { rightsPolicy: 'owner-accepted' });
  const rasterize = async () => {
    calls++;
    return Buffer.from('png');
  };
  const a = await renderCard('pick', '2', { b: 2, a: 1 }, build, {
    rightsPolicy: 'owner-accepted',
    cache,
    rasterize,
  });
  assert.ok(a);
  assert.equal(
    (await renderCard('pick', '2', { a: 1, b: 2 }, build, {
      rightsPolicy: 'owner-accepted',
      cache,
      rasterize,
    }))!.cacheKey,
    a.cacheKey,
  );
  assert.equal(calls, 1);
  const b = await renderCard(
    'pick',
    '2',
    {},
    () => pickCard(basePick, { rightsPolicy: 'documented-only' }),
    { rightsPolicy: 'documented-only', cache, rasterize },
  );
  assert.ok(b);
  assert.notEqual(a.cacheKey, b.cacheKey);
  for (let i = 0; i < 300; i++)
    cache.set(String(i), { ...a, png: Buffer.alloc(100), svg: 'svg' });
  assert.ok(cache.sizeBytes <= 10000);
  assert.equal(cache.get('0'), undefined);
  assert.ok(cache.get('299'));
});

test('all fixture view models reject forbidden metric fields at compile time and in data', () => {
  type Forbidden =
    | 'confidence'
    | 'edge'
    | 'probability'
    | 'ev'
    | 'clv'
    | 'promotionScore';
  type Clean<T> = Extract<keyof T, Forbidden> extends never ? true : false;
  const clean: [
    Clean<PickView>,
    Clean<RecapSummary>,
    Clean<RecapPickLine>,
    Clean<RecapSummary['topPlay']>,
    Clean<SettlementView>,
    Clean<PerformanceRow>,
  ] = [true, true, true, true, true, true];
  assert.ok(clean.every(Boolean));
  function check(value: unknown): void {
    if (!value || typeof value !== 'object') return;
    for (const [key, child] of Object.entries(value)) {
      assert.doesNotMatch(
        key,
        /^(confidence|edge|probability|ev|clv|promotionScore)$/i,
      );
      check(child);
    }
  }
  for (const fixture of fixtureMatrix()) check(fixture.input);
});

test('MATCHUP replaces a colour block with an admitted canonical team logo under both policies', async () => {
  const art = await validatedArt(
    'bos',
    'https://a.espncdn.com/i/teamlogos/nba/500/bos.png',
    await readFile(new URL('assets/fixtures/team-nba-bos.png', root)),
    'owner-accepted',
  );
  assert.ok(art);
  for (const rightsPolicy of ['owner-accepted', 'documented-only'] as const) {
    const card = pickCard(
      { ...basePick, away: { ...basePick.away!, art } },
      { rightsPolicy },
    );
    checkLayout(card);
    assert.match(card.svg, /MATCHUP/);
    assert.equal(
      card.assets.some((asset) => asset.participantId === 'bos'),
      rightsPolicy === 'owner-accepted',
    );
  }
});

test('long unpicked team abbreviations stay below HOME and AWAY labels', () => {
  const card = pickCard(
    {
      ...basePick,
      away: { ...basePick.away!, abbreviation: 'LONGTEAMNAME' },
      pickedSide: 'home',
    },
    { rightsPolicy: 'documented-only' },
  );
  checkLayout(card);
});

test('changing the deployment constant to public fails closed under both policies', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ut-deployment-scope-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const source = await readFile(
    new URL('./art-rights.ts', import.meta.url),
    'utf8',
  );
  const mutated = source
    .replace(
      "ART_DEPLOYMENT_SCOPE = 'private-server'",
      "ART_DEPLOYMENT_SCOPE = 'public'",
    )
    .replace(
      "from '@unit-talk/domain'",
      `from '${new URL('../domain/src/index.ts', root).href}'`,
    );
  assert.notEqual(mutated, source);
  const file = join(directory, 'scope.mts');
  await writeFile(file, mutated);
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `const { admittedUrl } = await import(${JSON.stringify('file://' + file)}); for (const policy of ['owner-accepted','documented-only']) { if (admittedUrl('https://cdn.nba.com/a.png',policy) !== null) process.exit(2); }`,
    ],
    {
      encoding: 'utf8',
      timeout: 10000,
    },
  );
  assert.equal(result.status, 0, result.stderr);
});

test('parlay SVG and alt text contain no team name or abbreviation absent from the legs', async () => {
  const leagueLogos = await loadLeagueLogos('owner-accepted');
  const art = await validatedArt(
    basePick.participantId,
    url,
    bytes,
    'owner-accepted',
  );
  assert.ok(art);
  for (const rightsPolicy of ['owner-accepted', 'documented-only'] as const) {
    for (const fixture of pickFixtures.filter((p) => p.market === 'parlay')) {
      // Even stale event/art fields supplied by a caller must not invent an association.
      const card = pickCard(
        {
          ...fixture,
          sport: 'NBA',
          league: 'NBA',
          participantId: basePick.participantId,
          away: basePick.away!,
          home: basePick.home!,
          art,
        },
        {
          rightsPolicy,
          leagueLogos,
        },
      );
      checkLayout(card);
      assert.match(card.svg, new RegExp(`${fixture.legs!.length} LEGS`));
      assert.doesNotMatch(
        card.svg + card.altText,
        /Boston Celtics|Detroit Pistons|\bBOS\b|\bDET\b|\bNBA\b|MATCHUP/,
      );
      assert.equal(card.assets.length, 0);
      assert.doesNotMatch(card.svg, /data:image/);
      for (const leg of fixture.legs!) assert.ok(card.altText.includes(leg));
    }
  }
});

test('daily recap uses source market labels and omits an absent market segment', () => {
  const daily = recapFixtures[0]!;
  assert.deepEqual(
    daily.picks.map((p) => p.market),
    [
      'Spread',
      'Spread',
      'Player prop',
      'Total',
      'Team total',
      'Total',
      'Team total',
      'Team total',
      'Team total',
    ],
  );
  for (const card of recapCard(daily, { rightsPolicy: 'owner-accepted' })!)
    assert.doesNotMatch(card.svg + card.altText, /Settled selection/i);
  const { market: _market, ...pick } = daily.picks[0]!;
  const card = recapCard(
    { ...daily, picks: [pick] },
    { rightsPolicy: 'owner-accepted' },
  )![0]!;
  assert.ok(card.svg.includes(`1. ${pick.selection}</text>`));
  assert.ok(card.altText.includes(`${pick.selection}; ${pick.result};`));
  assert.doesNotMatch(
    card.svg + card.altText,
    /undefined|null|Settled selection/,
  );
});

test('long NCAAF and individual synthetic opponents match their sport', () => {
  const long = pickFixtures.find((p) => p.id === 'long-team-synthetic')!;
  assert.equal(long.sport, 'NCAAF');
  assert.equal(long.away!.name, 'Synthetic State University');
  const individual = pickFixtures.find((p) => p.id === 'individual-synthetic')!;
  assert.equal(individual.sport, 'TENNIS');
  assert.equal(individual.home!.name, 'Synthetic tennis opponent');
  for (const pick of [long, individual])
    assert.doesNotMatch(
      pickCard(pick, { rightsPolicy: 'owner-accepted' }).svg +
        pickCard(pick, { rightsPolicy: 'owner-accepted' }).altText,
      /Boston|Detroit|Celtics|Pistons/,
    );
});

test('MATCHUP header and league badge share a baseline; side labels align above abbreviations; accent stays gold', () => {
  const pick = pickFixtures.find((p) => p.id === '8a095b43')!;
  const card = pickCard(pick, { rightsPolicy: 'documented-only' });
  checkLayout(card);
  const box = (id: string) => card.boxes.find((b) => b.id === id)!;
  assert.equal(box('matchup-label').x, 812);
  assert.equal(
    box('matchup-label').y + box('matchup-label').height / 1.2,
    box('league-badge').y + box('league-badge').height / 1.2,
  );
  for (const i of [0, 1]) {
    assert.equal(box(`side-${i}`).x, box(`abbr-${i}`).x);
    assert.ok(
      box(`side-${i}`).y + box(`side-${i}`).height < box(`abbr-${i}`).y,
    );
  }
  assert.match(
    card.svg,
    /<rect x="784" y="176" width="360" height="5" fill="#C7A34B"/,
  );
});
