import { fileURLToPath } from 'node:url';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  loadLeagueLogos,
  loadFontCss,
  discordPreview,
  renderCard,
  RenderCache,
  fetchAndCacheArt,
  artCacheSize,
  TEMPLATE_VERSION,
  type RightsPolicy,
  type PickView,
} from '../../packages/presentation-cards/src/index.js';
import {
  fixtureMatrix,
  pickFixtures,
  settlementFixtures,
} from '../../packages/presentation-cards/src/fixtures.js';
// The preview caller supplies fontconfig; the reusable package does not access environment.
process.env['FONTCONFIG_FILE'] = fileURLToPath(
  new URL(
    '../../packages/presentation-cards/fonts/fonts.conf',
    import.meta.url,
  ),
);
const output = resolve(
  '.out/presentation-v2',
  new Date().toISOString().slice(0, 10),
);
const source = resolve('packages/presentation-cards/assets/fixtures');
const files: Readonly<Record<string, string>> = {
  '1628369': 'nba-1628369.png',
  uga: 'team-ncaa-61.png',
  '4285679': 'mma-espn-4285679.png',
  lar: 'team-nfl-lar.png',
  mia: 'team-ncaa-2390.png',
};
async function withArt(p: PickView): Promise<PickView> {
  const file = files[p.participantId];
  if (!file) return p;
  const bytes = await readFile(join(source, file));
  const url =
    p.participantId === '1628369'
      ? 'https://cdn.nba.com/headshots/nba/latest/1040x760/1628369.png'
      : p.participantId === '4285679'
        ? 'https://a.espncdn.com/i/headshots/mma/players/full/4285679.png'
        : `https://a.espncdn.com/i/teamlogos/${p.participantId === 'lar' ? 'nfl/500/lar' : 'ncaa/500/' + (p.participantId === 'uga' ? '61' : '2390')}.png`;
  const art = await fetchAndCacheArt(p.participantId, url, {
    cacheDir: join(output, 'art-cache'),
    rightsPolicy: 'owner-accepted',
    logo: !['1628369', '4285679'].includes(p.participantId),
    fetchImpl: async () =>
      new Response(new Uint8Array(bytes), {
        headers: { 'content-type': 'image/png' },
      }),
  });
  return art ? { ...p, art } : p;
}
function stats(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: sorted[Math.ceil(sorted.length * 0.5) - 1] ?? 0,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1] ?? 0,
    max: sorted.at(-1) ?? 0,
  };
}
async function main() {
  const fontCss = await loadFontCss(),
    metrics: unknown[] = [];
  const artPicks = await Promise.all(pickFixtures.map(withArt));
  const artSettlements = await Promise.all(
    settlementFixtures.map(async (s) => ({
      ...s,
      pick: await withArt(s.pick),
    })),
  );
  for (const rightsPolicy of [
    'owner-accepted',
    'documented-only',
  ] as const satisfies readonly RightsPolicy[]) {
    const leagueLogos = await loadLeagueLogos(rightsPolicy),
      ctx = { rightsPolicy, leagueLogos, fontCss };
    const dir = join(output, rightsPolicy);
    await mkdir(dir, { recursive: true });
    const matrix = [
      ...fixtureMatrix().map((f) => ({ ...f, id: f.id + '-no-art' })),
      ...fixtureMatrix(artPicks, artSettlements)
        .filter(
          (f) => f.id.startsWith('pick-') || f.id.startsWith('settlement-'),
        )
        .map((f) => ({ ...f, id: f.id + '-cached-art' })),
    ];
    for (const fixture of matrix) {
      const cards = fixture.build(ctx);
      for (const [page, card] of cards.entries()) {
        const id = `${fixture.id}-${page + 1}`,
          cold: number[] = [],
          warm: number[] = [];
        const cache = new RenderCache();
        let start = performance.now();
        const result = await renderCard(
          card.templateId,
          TEMPLATE_VERSION,
          fixture.input,
          () => fixture.build(ctx)[page] ?? null,
          { rightsPolicy: rightsPolicy, cache },
        );
        cold.push(performance.now() - start);
        if (!result) throw new Error('Failed render ' + id);
        for (let run = 0; run < 5; run++) {
          start = performance.now();
          if (
            !(await renderCard(
              card.templateId,
              TEMPLATE_VERSION,
              fixture.input,
              () => fixture.build(ctx)[page] ?? null,
              { rightsPolicy: rightsPolicy, cache },
            ))
          )
            throw new Error('Failed warm ' + id);
          warm.push(performance.now() - start);
        }
        await Promise.all([
          writeFile(join(dir, id + '.svg'), card.svg),
          writeFile(join(dir, id + '.png'), result.png),
          writeFile(join(dir, id + '.alt.txt'), card.altText),
        ]);
        for (const [label, width] of [
          ['desktop', 900],
          ['mobile', 360],
        ] as const) {
          await writeFile(
            join(dir, id + '-discord-' + label + '.png'),
            await discordPreview(result.png, card, width, rightsPolicy),
          );
        }
        const entry = {
          id,
          rightsPolicy,
          coldMs: stats(cold),
          warmMs: stats(warm),
          pngBytes: result.png.length,
          svgBytes: Buffer.byteLength(card.svg),
        };
        metrics.push(entry);
        if (
          entry.warmMs.p95 > 500 ||
          ((card.templateId === 'pick' || card.templateId === 'settlement') &&
            entry.pngBytes > 250 * 1024)
        )
          throw new Error('Performance budget exceeded ' + id);
      }
    }
  }
  await writeFile(
    join(output, 'metrics.json'),
    JSON.stringify(
      {
        generatedAt: new Date().toISOString(),
        artCacheBytes: await artCacheSize(join(output, 'art-cache')),
        cards: metrics,
      },
      null,
      2,
    ) + '\n',
  );
  console.log(
    JSON.stringify({
      output,
      cards: metrics.length,
      metrics: join(output, 'metrics.json'),
    }),
  );
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
