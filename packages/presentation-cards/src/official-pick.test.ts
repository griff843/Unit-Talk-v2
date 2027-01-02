import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import {
  limitImageMemory,
  loadLeagueLogos,
  loadTeam,
  loadTeamList,
  officialPickAlt,
  officialPickCard,
  preparePhoto,
  RenderCache,
  renderCard,
  validatedArt,
  type Card,
  type OfficialPickView,
  type PreparedPhoto,
  type TemplateContext,
} from './index.js';
import {
  buildSample,
  DECEMBER_16,
  LAYOUT_SAMPLES,
} from './official-pick-samples.js';
const context: TemplateContext = {
  rightsPolicy: 'owner-accepted',
  leagueLogos: await loadLeagueLogos('owner-accepted'),
};
const fixture = await readFile(
  new URL('../assets/fixtures/nba-1628369.png', import.meta.url),
);
const PLAYER = 'player-1',
  URL_ = 'https://cdn.nba.com/headshots/player-1.png';
async function photoOf(bytes: Buffer): Promise<PreparedPhoto | null> {
  const art = await validatedArt(PLAYER, URL_, bytes, 'owner-accepted');
  assert.ok(art);
  return preparePhoto(art, PLAYER, context);
}
const solidBytes = await sharp(await sharp(fixture).trim().toBuffer())
  .flatten({ background: '#8C9096' })
  .png()
  .toBuffer();
const cutout = await photoOf(fixture),
  solid = await photoOf(solidBytes);
const words = (card: Card): string[] =>
  [...card.svg.matchAll(/<text[^>]*>([^<]*)<\/text>/gu)].map((m) => m[1]!);
function checkBoxes(card: Card, id: string): void {
  for (const [i, a] of card.boxes.entries()) {
    assert.ok(
      a.x >= 49 && a.y >= 20 && a.x + a.width <= 1200 && a.y + a.height <= 660,
      `${id} out of bounds ${JSON.stringify(a)}`,
    );
    for (const b of card.boxes.slice(i + 1))
      assert.ok(
        a.x + a.width <= b.x + 0.1 ||
          b.x + b.width <= a.x + 0.1 ||
          a.y + a.height <= b.y + 0.1 ||
          b.y + b.height <= a.y + 0.1,
        `${id} overlap ${JSON.stringify([a, b])}`,
      );
  }
}
const moneyline = (await buildSample(DECEMBER_16[0]!)).view;
const prop = (await buildSample(LAYOUT_SAMPLES[0]!)).view;
/** Wed, Dec 30 · 10:30 PM ET: as wide as a start gets. */
const LONGEST_START = '2026-12-31T03:30:00Z';
const without = (
  view: OfficialPickView,
  key: keyof OfficialPickView,
): OfficialPickView => {
  const copy = { ...view };
  delete copy[key];
  return copy;
};
for (const sample of [...DECEMBER_16, ...LAYOUT_SAMPLES])
  test(`WORK-2026121553 sample ${sample.id} draws in full with nothing overlapping`, async () => {
    const { id, view, photo } = await buildSample(sample);
    const card = officialPickCard(
      { ...view, startsAt: LONGEST_START },
      context,
      photo === 'cutout' ? cutout : photo === 'solid' ? solid : null,
    );
    assert.ok(card);
    checkBoxes(card, id);
    const said = words(card);
    assert.ok(!said.join().includes('…'));
    const everything = `${said.join(' ')} ${card.altText}`;
    assert.doesNotMatch(everything, /GAME-TOTAL|\d\.\d\du|undefined|null|NaN/u);
    assert.ok(card.altText.length <= 1024);
    assert.equal(
      card.boxes.some((box) => box.id === 'photo'),
      !!photo,
    );
    const png = await sharp(Buffer.from(card.svg)).png().toBuffer();
    const meta = await sharp(png).metadata();
    assert.deepEqual([meta.width, meta.height], [1200, 675]);
    assert.ok(png.length <= 800 * 1024, `${png.length} bytes`);
  });
test('WORK-2026121553 every team draws as the pick and on both sides without overlapping', async () => {
  const ids = Object.keys(await loadTeamList());
  for (const [i, id] of ids.entries()) {
    const team = (await loadTeam(id, 'owner-accepted'))!,
      other = (await loadTeam(ids[(i + 1) % ids.length]!, 'owner-accepted'))!;
    const picked = officialPickCard(
      { ...moneyline, name: team.name, team, away: team, home: other },
      context,
    );
    const total = officialPickCard(
      {
        ...without(moneyline, 'team'),
        market: 'game-total',
        side: 'under',
        line: 221.5,
        away: other,
        home: team,
      },
      context,
    );
    assert.ok(picked && total, id);
    checkBoxes(picked, id);
    checkBoxes(total, id);
    const said = words(picked).join('|');
    assert.ok(said.includes(team.nickname.toUpperCase()), id);
    assert.ok(said.includes(team.code), id);
  }
});
test('WORK-2026121553 the card and its alt text carry the same values', () => {
  const card = officialPickCard(moneyline, context)!;
  for (const value of [
    'GOLDEN STATE',
    'WARRIORS',
    'MONEYLINE',
    '-167',
    '3 UNITS',
    'GSW',
    'IND',
    'griff843',
    'NBA MONEYLINE',
  ])
    assert.ok(words(card).includes(value), value);
  assert.equal(
    card.altText,
    'Official pick. NBA Moneyline: Golden State Warriors Moneyline. Odds -167. Stake 3 units. Golden State Warriors at Indiana Pacers. Capper griff843.',
  );
  const player = officialPickCard(prop, context, cutout)!;
  for (const value of [
    'JAYSON',
    'TATUM',
    'OVER 27.5 POINTS',
    'NBA PLAYER PROP',
  ])
    assert.ok(words(player).includes(value), value);
});
test('WORK-2026121553 odds and units read as a member expects', () => {
  for (const [stakeUnits, label] of [
    [1, '1 UNIT'],
    [2.5, '2.5 UNITS'],
    [0.25, '0.25 UNITS'],
    [10, '10 UNITS'],
  ] as const)
    assert.ok(
      words(officialPickCard({ ...moneyline, stakeUnits }, context)!).includes(
        label,
      ),
    );
  for (const [odds, label] of [
    [150, '+150'],
    [-110, '-110'],
  ] as const)
    assert.ok(
      words(officialPickCard({ ...moneyline, odds }, context)!).includes(label),
    );
});
test('WORK-2026121553 a missing or unclear value means no card', async () => {
  const total = (await buildSample(DECEMBER_16[1]!)).view;
  const bad: Record<string, OfficialPickView> = {
    odds: { ...moneyline, odds: Number.NaN },
    'zero odds': { ...moneyline, odds: 0 },
    units: { ...moneyline, stakeUnits: Number.NaN },
    'zero units': { ...moneyline, stakeUnits: 0 },
    capper: { ...moneyline, capper: '' },
    league: { ...moneyline, league: '' },
    name: { ...moneyline, name: '' },
    line: without(total, 'line'),
    side: without(total, 'side'),
    stat: without(prop, 'stat'),
    market: { ...moneyline, market: 'parlay' as OfficialPickView['market'] },
  };
  for (const [id, view] of Object.entries(bad))
    assert.equal(officialPickCard(view, context), null, id);
});
test('WORK-2026121553 text that would have to be cut short means no card', () => {
  const long = 'x'.repeat(200);
  for (const change of [
    { capper: long },
    { stakeUnits: 1 / 3 },
    { odds: -1e15 },
  ])
    assert.equal(officialPickCard({ ...moneyline, ...change }, context), null);
  assert.equal(officialPickCard({ ...prop, stat: long }, context), null);
  assert.equal(
    officialPickCard({ ...prop, name: `A ${long}` }, context, cutout),
    null,
  );
  assert.equal(
    officialPickCard({ ...prop, name: `${long} A` }, context, cutout),
    null,
  );
});
test('WORK-2026121553 names are written as text, never as markup', async () => {
  const card = officialPickCard(
    { ...prop, name: 'A <b>&"\'', capper: '<&">' },
    context,
  )!;
  assert.ok(card.svg.includes('&lt;B&gt;&amp;&quot;'));
  assert.ok(card.svg.includes('&lt;&amp;&quot;&gt;'));
  await sharp(Buffer.from(card.svg)).png().toBuffer();
});
test('WORK-2026121553 unknown teams get the black and gold card with the saved name', async () => {
  const { view } = await buildSample(
    LAYOUT_SAMPLES.find((s) => s.id === 'unknown-teams')!,
  );
  const card = officialPickCard(view, context)!;
  assert.ok(words(card).includes('NORTH CAROLINA CENTRAL'));
  assert.ok(words(card).includes('North Carolina Central @ Virginia Tech'));
  assert.ok(!card.boxes.some((box) => /hero|away|home/u.test(box.id)));
});
test('WORK-2026121553 a photo is drawn only beside the player\u2019s known team', () => {
  const pair = officialPickCard(without(prop, 'team'), context, cutout)!;
  assert.ok(!pair.boxes.some((box) => box.id === 'photo'));
  assert.ok(pair.boxes.some((box) => box.id === 'away-logo'));
  const line = officialPickCard(moneyline, context, cutout)!;
  assert.ok(!line.boxes.some((box) => box.id === 'photo'));
});
test('WORK-2026121553 a solid photo gets a frame and a see-through one does not', () => {
  assert.equal(solid?.framed, true);
  assert.equal(cutout?.framed, false);
  assert.ok(officialPickCard(prop, context, solid)!.svg.includes('#frame'));
  assert.ok(
    !officialPickCard(prop, context, cutout)!.svg.includes('url(#frame)'),
  );
});
test('WORK-2026121553 empty space around the player is cropped off', async () => {
  const size = async (photo: PreparedPhoto | null) => {
    const bytes = Buffer.from(photo!.dataUri.split(',')[1]!, 'base64');
    const { width, height } = await sharp(bytes).metadata();
    return [width, height];
  };
  const padded = await sharp(fixture)
    .extend({
      top: 200,
      left: 300,
      right: 300,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .png()
    .toBuffer();
  const [a, b] = [await size(cutout), await size(await photoOf(padded))];
  assert.ok(
    Math.abs(a[0]! - b[0]!) <= 2 && Math.abs(a[1]! - b[1]!) <= 2,
    `${a} ${b}`,
  );
});
test('WORK-2026121553 an empty or one-color picture gives the name card, not a crash', async () => {
  for (const alpha of [0, 1])
    assert.equal(
      await photoOf(
        await sharp({
          create: {
            width: 300,
            height: 300,
            channels: 4,
            background: { r: 90, g: 90, b: 90, alpha },
          },
        })
          .png()
          .toBuffer(),
      ),
      null,
      `alpha ${alpha}`,
    );
});
test('WORK-2026121553 another player\u2019s photo is refused', async () => {
  const art = (await validatedArt(
    'someone-else',
    URL_,
    fixture,
    'owner-accepted',
  ))!;
  assert.equal(await preparePhoto(art, PLAYER, context), null);
  assert.equal(await preparePhoto(undefined, PLAYER, context), null);
});
test('WORK-2026121553 the drawing hook settles only when the drawing has really finished', async () => {
  for (const fails of [false, true]) {
    let finish!: () => void;
    const held = new Promise<void>((resolve) => (finish = resolve));
    let work: Promise<void> | undefined,
      done = false;
    const result = await renderCard(
      'official-pick',
      '1',
      {},
      () => officialPickCard(moneyline, context),
      {
        rightsPolicy: 'owner-accepted',
        deadlineMs: 30,
        cache: new RenderCache(0),
        rasterize: async () => {
          await held;
          if (fails) throw new Error('late');
          return Buffer.alloc(1);
        },
        onWork: (value) => {
          work = value.then(() => {
            done = true;
          });
        },
      },
    );
    assert.equal(result, null);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(done, false);
    finish();
    await work;
    assert.equal(done, true);
  }
});
test('WORK-2026121553 the memory limit switches the image library\u2019s own cache off', () => {
  const threads = sharp.concurrency();
  sharp.cache({ memory: 50, files: 20, items: 100 });
  try {
    limitImageMemory();
    const { memory, files, items } = sharp.cache();
    assert.deepEqual([memory.max, files.max, items.max], [0, 0, 0]);
    assert.equal(sharp.concurrency(), 1);
  } finally {
    sharp.cache(true);
    sharp.concurrency(threads);
  }
});
test('WORK-2026121553 an image cache of 0 keeps nothing', async () => {
  const cache = new RenderCache(0);
  const result = await renderCard(
    'official-pick',
    '1',
    {},
    () => officialPickCard(moneyline, context),
    { rightsPolicy: 'owner-accepted', cache },
  );
  assert.ok(result);
  assert.equal(cache.sizeBytes, 0);
  assert.equal(cache.get(result.cacheKey), undefined);
});
test('WORK-2026121553 alt text names the saved team when the team is unknown', () => {
  assert.match(
    officialPickAlt({ ...without(moneyline, 'team'), name: 'Warriors' }),
    /NBA Moneyline: Warriors Moneyline\./u,
  );
});
test('the card says the day, date and start of the game in Eastern time, and nothing when it is not known', () => {
  for (const [startsAt, label] of [
    ['2027-01-03T00:30:00.000Z', 'Sat, Jan 2 · 7:30 PM ET'],
    ['2027-01-18T18:00:00Z', 'Mon, Jan 18 · 1:00 PM ET'],
    ['2027-01-03T05:30:00Z', 'Sun, Jan 3 · 12:30 AM ET'],
    ['2027-07-04T17:05:00+00:00', 'Sun, Jul 4 · 1:05 PM ET'],
  ] as const) {
    const card = officialPickCard({ ...moneyline, startsAt }, context)!;
    assert.ok(words(card).includes(label.toUpperCase()), label);
    assert.ok(card.altText.includes(` Starts ${label}. Capper`), card.altText);
  }
  const plain = officialPickCard(moneyline, context)!;
  for (const startsAt of ['2027-01-02', '2027-01-02T19:30:00', 'TBD'])
    assert.equal(
      officialPickCard({ ...moneyline, startsAt }, context)!.svg,
      plain.svg,
    );
  const recap = officialPickCard({ ...moneyline, startsAt: LONGEST_START }, context, null, {
    title: 'DAILY RECAP', date: 'Dec 30', won: true, result: 'WIN', units: '+1', color: '#22C55E',
  })!;
  assert.ok(!recap.boxes.some((box) => box.id === 'starts'), 'a recap is about games that are over');
});
